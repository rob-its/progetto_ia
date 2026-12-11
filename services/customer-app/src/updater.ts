import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppDatabase } from "./database.js";

type PollConfig = {
  instanceId: string;
  instanceKey: string;
  platformUrl: string;
  publicKey: string;
  dataDirectory: string;
  db: AppDatabase;
};

type ManifestPlugin = {
  slug: string;
  name: string;
  version: string;
  digest: string;
  artifactUrl: string;
  config: Record<string, unknown>;
};

type DesiredManifest = {
  stateVersion: number;
  tenantId: string;
  generatedAt: string;
  plugins: ManifestPlugin[];
};

type SignedManifest = { payload: string; signature: string };

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const versionPattern = /^[A-Za-z0-9._-]{1,64}$/;
const maxManifestBytes = 1 * 1024 * 1024;
const maxPluginBytes = 10 * 1024 * 1024;
const maxTotalPluginBytes = 50 * 1024 * 1024;

async function readLimitedResponse(response: Response, maximum: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    length += chunk.length;
    if (length > maximum) {
      await reader.cancel();
      throw new Error("response exceeds the configured maximum size");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseManifestEnvelope(value: unknown): SignedManifest {
  if (!isRecord(value) || typeof value.payload !== "string" ||
      typeof value.signature !== "string" || value.payload.length > maxManifestBytes) {
    throw new Error("invalid signed desired-state envelope");
  }
  const signature = Buffer.from(value.signature, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== value.signature) {
    throw new Error("invalid desired-state signature encoding");
  }
  return { payload: value.payload, signature: value.signature };
}

function validatePlugin(plugin: unknown): ManifestPlugin {
  if (!isRecord(plugin) ||
      typeof plugin.slug !== "string" || !slugPattern.test(plugin.slug) ||
      typeof plugin.name !== "string" || plugin.name.length < 1 || plugin.name.length > 100 ||
      typeof plugin.version !== "string" || !versionPattern.test(plugin.version) ||
      typeof plugin.digest !== "string" || !/^[a-f0-9]{64}$/.test(plugin.digest) ||
      typeof plugin.artifactUrl !== "string" || !isRecord(plugin.config)) {
    throw new Error("invalid plugin entry in manifest");
  }
  for (const key of Object.keys(plugin.config)) {
    if (key !== "apiBaseUrl") throw new Error("unsupported plugin configuration field");
  }
  const apiBaseUrl = plugin.config.apiBaseUrl;
  if (apiBaseUrl !== undefined) {
    if (typeof apiBaseUrl !== "string" || apiBaseUrl.length > 2048) {
      throw new Error("invalid plugin API URL");
    }
    const url = new URL(apiBaseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || !["", "/"].includes(url.pathname)) {
      throw new Error("invalid plugin API URL");
    }
  }
  return {
    slug: plugin.slug,
    name: plugin.name,
    version: plugin.version,
    digest: plugin.digest,
    artifactUrl: plugin.artifactUrl,
    config: plugin.config
  };
}

function validateManifest(payload: string, config: PollConfig): DesiredManifest {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error("invalid desired-state JSON");
  }
  if (!isRecord(value) ||
      !Number.isSafeInteger(value.stateVersion) || (value.stateVersion as number) < 1 ||
      value.tenantId !== config.instanceId ||
      typeof value.generatedAt !== "string" ||
      !Array.isArray(value.plugins) || value.plugins.length > 100) {
    throw new Error("invalid desired-state manifest");
  }
  const plugins = value.plugins.map(validatePlugin);
  const slugs = new Set(plugins.map(({ slug }) => slug));
  if (slugs.size !== plugins.length) throw new Error("duplicate plugin in manifest");
  return {
    stateVersion: value.stateVersion as number,
    tenantId: value.tenantId as string,
    generatedAt: value.generatedAt,
    plugins
  };
}

function artifactUrlForPlugin(config: PollConfig, plugin: ManifestPlugin): URL {
  let url: URL;
  try {
    url = new URL(plugin.artifactUrl, config.platformUrl);
  } catch {
    throw new Error("invalid plugin artifact URL");
  }
  const expectedPath = `/api/instances/${encodeURIComponent(config.instanceId)}` +
    `/artifacts/${encodeURIComponent(plugin.slug)}/${encodeURIComponent(plugin.version)}`;
  if (url.origin !== config.platformUrl || url.pathname !== expectedPath ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("plugin artifact URL is outside the configured platform");
  }
  return url;
}

async function downloadPlugin(config: PollConfig, plugin: ManifestPlugin): Promise<void> {
  const destination = join(config.dataDirectory, "plugins", plugin.slug, plugin.version);
  const bundlePath = join(destination, "bundle.js");
  try {
    const existing = readFileSync(bundlePath);
    if (createHash("sha256").update(existing).digest("hex") === plugin.digest) return;
    throw new Error("an immutable plugin release path already contains different bytes");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const response = await fetch(artifactUrlForPlugin(config, plugin), {
    headers: {
      Authorization: `Bearer ${config.instanceKey}`,
      Accept: "application/javascript"
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`plugin artifact download returned HTTP ${response.status}`);
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maxPluginBytes) throw new Error("plugin artifact exceeds the maximum size");
  const bytes = await readLimitedResponse(response, maxPluginBytes);
  if (createHash("sha256").update(bytes).digest("hex") !== plugin.digest) {
    throw new Error("plugin artifact failed digest verification");
  }

  mkdirSync(dirname(destination), { recursive: true });
  const temporaryDirectory = mkdtempSync(join(dirname(destination), ".plugin-stage-"));
  try {
    writeFileSync(join(temporaryDirectory, "bundle.js"), bytes, { mode: 0o440, flag: "wx" });
    renameSync(temporaryDirectory, destination);
  } catch (error) {
    rmSync(temporaryDirectory, { recursive: true, force: true });
    try {
      const existing = readFileSync(bundlePath);
      if (createHash("sha256").update(existing).digest("hex") === plugin.digest) return;
    } catch {
      throw error;
    }
    throw error;
  }
}

function applyDesiredState(config: PollConfig, manifest: DesiredManifest): boolean {
  const current = config.db.prepare("SELECT version FROM instance_state WHERE id = 1")
    .get() as { version: number };
  if (manifest.stateVersion < current.version) throw new Error("stale desired-state manifest");

  const transaction = config.db.transaction(() => {
    const included = new Set(manifest.plugins.map(({ slug }) => slug));
    for (const row of config.db.prepare("SELECT slug FROM plugin_state").all() as Array<{ slug: string }>) {
      if (!included.has(row.slug)) {
        config.db.prepare("DELETE FROM plugin_state WHERE slug = ?").run(row.slug);
      }
    }
    const upsert = config.db.prepare(`
      INSERT INTO plugin_state (slug, name, version, digest, config_json, state_version, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        version = excluded.version,
        digest = excluded.digest,
        config_json = excluded.config_json,
        state_version = excluded.state_version,
        installed_at = excluded.installed_at
    `);
    for (const plugin of manifest.plugins) {
      upsert.run(plugin.slug, plugin.name, plugin.version, plugin.digest,
        JSON.stringify(plugin.config), manifest.stateVersion, new Date().toISOString());
    }
    config.db.prepare(`
      UPDATE instance_state SET version = ?, last_success_at = ?, last_error = NULL WHERE id = 1
    `).run(manifest.stateVersion, new Date().toISOString());
  });
  transaction();
  return manifest.stateVersion > current.version;
}

async function sendAcknowledgment(
  config: PollConfig,
  stateVersion: number,
  status: "applied" | "failed"
): Promise<void> {
  await fetch(`${config.platformUrl}/api/instances/${encodeURIComponent(config.instanceId)}/ack`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.instanceKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ stateVersion, status }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000)
  });
}

export async function reconcileOnce(config: PollConfig): Promise<void> {
  const response = await fetch(
    `${config.platformUrl}/api/instances/${encodeURIComponent(config.instanceId)}/desired-state`,
    {
      headers: { Authorization: `Bearer ${config.instanceKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    }
  );
  if (!response.ok) throw new Error(`platform returned HTTP ${response.status}`);
  const body = (await readLimitedResponse(response, maxManifestBytes * 2)).toString("utf8");
  let rawEnvelope: unknown;
  try {
    rawEnvelope = JSON.parse(body);
  } catch {
    throw new Error("invalid signed desired-state response");
  }
  const envelope = parseManifestEnvelope(rawEnvelope);
  const publicKey = createPublicKey({
    key: Buffer.from(config.publicKey, "base64"),
    format: "der",
    type: "spki"
  });
  if (publicKey.asymmetricKeyType !== "ed25519" ||
      !verify(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, "base64"))) {
    throw new Error("desired-state signature verification failed");
  }
  const manifest = validateManifest(envelope.payload, config);
  const current = config.db.prepare("SELECT version FROM instance_state WHERE id = 1")
    .get() as { version: number };
  if (manifest.stateVersion < current.version) throw new Error("stale desired-state manifest");

  let totalBytes = 0;
  for (const plugin of manifest.plugins) {
    await downloadPlugin(config, plugin);
    const statSize = readFileSync(join(config.dataDirectory, "plugins", plugin.slug, plugin.version, "bundle.js")).length;
    totalBytes += statSize;
    if (totalBytes > maxTotalPluginBytes) throw new Error("total plugin artifact size exceeds the maximum");
  }
  applyDesiredState(config, manifest);
  await sendAcknowledgment(config, manifest.stateVersion, "applied");
}

export function startPoller(config: PollConfig, intervalMs: number): () => void {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 10_000 || intervalMs > 24 * 60 * 60 * 1000) {
    throw new Error("POLL_INTERVAL_MS must be between 10000 and 86400000");
  }
  let stopped = false;
  let running = false;
  const poll = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await reconcileOnce(config);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : "unknown polling error";
      config.db.prepare("UPDATE instance_state SET last_error = ? WHERE id = 1").run(message);
      console.error("central configuration poll failed:", message);
      const current = config.db.prepare("SELECT version FROM instance_state WHERE id = 1")
        .get() as { version: number };
      await sendAcknowledgment(config, current.version, "failed").catch(() => undefined);
    } finally {
      running = false;
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
