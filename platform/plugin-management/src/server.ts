import argon2 from "argon2";
import {
  createHash,
  randomBytes,
  sign,
  timingSafeEqual,
  createPrivateKey,
  type KeyObject
} from "node:crypto";
import { mkdirSync, linkSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express, {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response
} from "express";
import type { PlatformDatabase } from "./database.js";
import { openDatabase } from "./database.js";
import { ensurePlatformAdmin } from "./bootstrap.js";

const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const maxArtifactBytes = 10 * 1024 * 1024;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const instancePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type PlatformConfig = {
  db: PlatformDatabase;
  dataDirectory: string;
  appOrigin: string;
  cookieSecure: boolean;
  signingKey: KeyObject;
};

type LoginAttempt = { count: number; resetAt: number };
type TenantRow = {
  id: string;
  name: string;
  enabled: number;
  desired_version: number;
  applied_version: number;
  last_seen_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
};
type ReleaseRow = {
  plugin_slug: string;
  version: string;
  digest: string;
  artifact_path: string;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function validOrigin(config: PlatformConfig, request: Request, response: Response): boolean {
  if (request.get("origin") !== config.appOrigin) {
    response.status(403).json({ error: "invalid_origin" });
    return false;
  }
  return true;
}

function setSessionCookie(response: Response, token: string, secure: boolean): void {
  response.cookie("platform_session", token, {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/",
    maxAge: sessionLifetimeMs
  });
}

function clearSessionCookie(response: Response, secure: boolean): void {
  response.clearCookie("platform_session", {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/"
  });
}

function createLoginLimiter() {
  const attempts = new Map<string, LoginAttempt>();
  return (key: string): boolean => {
    const now = Date.now();
    const existing = attempts.get(key);
    if (!existing || existing.resetAt <= now) {
      attempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
      return true;
    }
    if (existing.count >= 5) return false;
    existing.count += 1;
    return true;
  };
}

function authSession(config: PlatformConfig) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const token = readCookie(request, "platform_session");
    if (!token || token.length > 128) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const admin = config.db.prepare(`
      SELECT a.username FROM admin_sessions s
      JOIN platform_admin a ON a.id = 1
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(hash(token), new Date().toISOString()) as { username: string } | undefined;
    if (!admin) {
      clearSessionCookie(response, config.cookieSecure);
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    response.locals.actor = admin.username;
    next();
  };
}

function recordAudit(
  db: PlatformDatabase,
  actor: string,
  action: string,
  subject: string,
  details: Record<string, unknown> = {}
): void {
  db.prepare(`
    INSERT INTO admin_audit (actor, action, subject, details_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(actor, action, subject, JSON.stringify(details), new Date().toISOString());
}

function validApiBase(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || !["", "/"].includes(url.pathname)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function createInstanceKey(): string {
  return `instance_${randomBytes(32).toString("base64url")}`;
}

function issueTenantId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "customer";
  return `${base}-${randomBytes(4).toString("hex")}`;
}

function tokenDigestMatches(token: string, expected: string): boolean {
  if (!token || token.length > 256 || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const actual = Buffer.from(hash(token), "hex");
  const wanted = Buffer.from(expected, "hex");
  return timingSafeEqual(actual, wanted);
}

function authenticateInstance(config: PlatformConfig, request: Request, instanceId: string): TenantRow | undefined {
  const authorization = request.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{40,128})$/.exec(authorization);
  if (!match) return undefined;
  const tenant = config.db.prepare("SELECT * FROM tenants WHERE id = ?")
    .get(instanceId) as TenantRow & { poll_key_hash: string } | undefined;
  if (!tenant || !tokenDigestMatches(match[1]!, tenant.poll_key_hash)) return undefined;
  config.db.prepare("UPDATE tenants SET last_seen_at = ? WHERE id = ?")
    .run(new Date().toISOString(), instanceId);
  return tenant;
}

async function readArtifact(request: Request): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maxArtifactBytes) throw new Error("artifact_too_large");
    chunks.push(bytes);
  }
  if (length === 0) throw new Error("empty_artifact");
  return Buffer.concat(chunks, length);
}

function validatePluginConfig(value: unknown): { apiBaseUrl?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid_configuration");
  }
  const config = value as Record<string, unknown>;
  if (Object.keys(config).some((key) => key !== "apiBaseUrl")) {
    throw new Error("unsupported_configuration_field");
  }
  if (config.apiBaseUrl === undefined) return {};
  const apiBaseUrl = validApiBase(config.apiBaseUrl);
  if (!apiBaseUrl) throw new Error("invalid_api_base_url");
  return { apiBaseUrl };
}

function auditActor(response: Response): string {
  return typeof response.locals.actor === "string" ? response.locals.actor : "unknown";
}

export function createPlatformApp(config: PlatformConfig): express.Express {
  const app = express();
  const loginAllowed = createLoginLimiter();
  const requireAdmin = authSession(config);
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    if (request.path.startsWith("/api/")) response.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "64kb", strict: true }));

  app.get("/healthz", (_request, response) => response.status(200).json({ status: "ok" }));

  app.post("/api/admin/login", async (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const ip = request.socket.remoteAddress ?? "unknown";
    if (!loginAllowed(ip)) {
      response.setHeader("Retry-After", "900");
      response.status(429).json({ error: "too_many_attempts" });
      return;
    }
    const username = request.body?.username;
    const password = request.body?.password;
    if (typeof username !== "string" || typeof password !== "string" || password.length > 1024) {
      response.status(400).json({ error: "invalid_credentials" });
      return;
    }
    const admin = config.db.prepare("SELECT username, password_hash FROM platform_admin WHERE id = 1")
      .get() as { username: string; password_hash: string } | undefined;
    const matches = admin ? await argon2.verify(admin.password_hash, password).catch(() => false) : false;
    if (!admin || admin.username !== username || !matches) {
      response.status(401).json({ error: "invalid_credentials" });
      return;
    }
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    config.db.prepare(`
      INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)
    `).run(hash(token), now.toISOString(), new Date(now.getTime() + sessionLifetimeMs).toISOString());
    setSessionCookie(response, token, config.cookieSecure);
    response.json({ username: admin.username });
  });

  const adminRouter = express.Router();
  adminRouter.use("/api/admin", requireAdmin);
  adminRouter.use("/api/tenants", requireAdmin);
  adminRouter.use("/api/plugins", requireAdmin);
  adminRouter.post("/api/admin/logout", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const token = readCookie(request, "platform_session");
    if (token) config.db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(hash(token));
    clearSessionCookie(response, config.cookieSecure);
    response.status(204).end();
  });
  adminRouter.get("/api/admin/me", (_request, response) => {
    response.json({ username: response.locals.actor });
  });

  adminRouter.get("/api/tenants", (_request, response) => {
    const rows = config.db.prepare(`
      SELECT id, name, enabled, desired_version, applied_version, last_seen_at,
        last_status, last_error, created_at
      FROM tenants ORDER BY created_at DESC
    `).all();
    response.json(rows);
  });

  adminRouter.post("/api/tenants", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const name = request.body?.name;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      response.status(400).json({ error: "invalid_name" });
      return;
    }
    let id = issueTenantId(name.trim());
    while (config.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(id)) {
      id = issueTenantId(name.trim());
    }
    const key = createInstanceKey();
    const now = new Date().toISOString();
    config.db.prepare(`
      INSERT INTO tenants (id, name, poll_key_hash, enabled, desired_version, created_at)
      VALUES (?, ?, ?, 1, 1, ?)
    `).run(id, name.trim(), hash(key), now);
    recordAudit(config.db, auditActor(response), "tenant.created", id, { name: name.trim() });
    response.status(201).json({ id, name: name.trim(), instanceKey: key });
  });

  adminRouter.post("/api/tenants/:id/rotate-key", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    if (!instancePattern.test(request.params.id)) {
      response.status(400).json({ error: "invalid_instance_id" });
      return;
    }
    const key = createInstanceKey();
    const result = config.db.prepare("UPDATE tenants SET poll_key_hash = ? WHERE id = ?")
      .run(hash(key), request.params.id);
    if (result.changes !== 1) {
      response.status(404).json({ error: "tenant_not_found" });
      return;
    }
    recordAudit(config.db, auditActor(response), "tenant.key_rotated", request.params.id);
    response.json({ instanceKey: key });
  });

  adminRouter.patch("/api/tenants/:id", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    if (!instancePattern.test(request.params.id) || typeof request.body?.enabled !== "boolean") {
      response.status(400).json({ error: "invalid_tenant_update" });
      return;
    }
    const result = config.db.prepare(`
      UPDATE tenants SET enabled = ?, desired_version = desired_version + 1 WHERE id = ?
    `).run(request.body.enabled ? 1 : 0, request.params.id);
    if (result.changes !== 1) {
      response.status(404).json({ error: "tenant_not_found" });
      return;
    }
    recordAudit(config.db, auditActor(response), request.body.enabled ? "tenant.enabled" : "tenant.disabled",
      request.params.id);
    response.status(204).end();
  });

  adminRouter.get("/api/plugins", (_request, response) => {
    const plugins = config.db.prepare("SELECT slug, name, created_at FROM plugins ORDER BY name").all() as
      Array<{ slug: string; name: string; created_at: string }>;
    const releases = config.db.prepare(`
      SELECT plugin_slug, version, digest, created_at FROM plugin_releases
      ORDER BY created_at DESC
    `).all();
    response.json(plugins.map((plugin) => ({
      ...plugin,
      releases: releases.filter((release) =>
        (release as { plugin_slug: string }).plugin_slug === plugin.slug)
    })));
  });

  adminRouter.post("/api/plugins", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const { slug, name } = request.body ?? {};
    if (typeof slug !== "string" || !slugPattern.test(slug) ||
        typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      response.status(400).json({ error: "invalid_plugin" });
      return;
    }
    try {
      config.db.prepare("INSERT INTO plugins (slug, name, created_at) VALUES (?, ?, ?)")
        .run(slug, name.trim(), new Date().toISOString());
    } catch {
      response.status(409).json({ error: "plugin_exists" });
      return;
    }
    recordAudit(config.db, auditActor(response), "plugin.created", slug, { name: name.trim() });
    response.status(201).json({ slug, name: name.trim(), releases: [] });
  });

  adminRouter.put("/api/plugins/:slug/releases/:version", async (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const { slug, version } = request.params;
    if (!slugPattern.test(slug) || !versionPattern.test(version) ||
        !config.db.prepare("SELECT 1 FROM plugins WHERE slug = ?").get(slug)) {
      response.status(400).json({ error: "invalid_release" });
      return;
    }
    if (request.get("content-type")?.split(";")[0] !== "application/javascript") {
      response.status(415).json({ error: "javascript_bundle_required" });
      return;
    }
    if (config.db.prepare("SELECT 1 FROM plugin_releases WHERE plugin_slug = ? AND version = ?")
      .get(slug, version)) {
      response.status(409).json({ error: "release_is_immutable" });
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await readArtifact(request);
    } catch (error) {
      response.status(400).json({
        error: error instanceof Error && error.message === "artifact_too_large"
          ? "artifact_too_large"
          : "invalid_artifact"
      });
      return;
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const artifactPath = join(config.dataDirectory, "artifacts", slug, `${version}.js`);
    mkdirSync(dirname(artifactPath), { recursive: true });
    const stagingPath = `${artifactPath}.staging-${randomBytes(6).toString("hex")}`;
    writeFileSync(stagingPath, bytes, { mode: 0o440, flag: "wx" });
    let linked = false;
    try {
      linkSync(stagingPath, artifactPath);
      linked = true;
      config.db.prepare(`
        INSERT INTO plugin_releases (plugin_slug, version, digest, artifact_path, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(slug, version, digest, artifactPath, new Date().toISOString());
    } catch {
      if (linked) unlinkSync(artifactPath);
      response.status(409).json({ error: "release_could_not_be_published" });
      return;
    } finally {
      try { unlinkSync(stagingPath); } catch { /* staging file was already removed */ }
    }
    recordAudit(config.db, auditActor(response), "release.published", `${slug}@${version}`, { digest });
    response.status(201).json({ slug, version, digest });
  });

  adminRouter.get("/api/tenants/:id/plugins", (request, response) => {
    if (!instancePattern.test(request.params.id)) {
      response.status(400).json({ error: "invalid_instance_id" });
      return;
    }
    const plugins = config.db.prepare(`
      SELECT tp.plugin_slug AS slug, p.name, tp.enabled, tp.version, tp.config_json, tp.updated_at
      FROM tenant_plugins tp
      JOIN plugins p ON p.slug = tp.plugin_slug
      WHERE tp.tenant_id = ?
      ORDER BY p.name
    `).all(request.params.id) as Array<{
      slug: string; name: string; enabled: number; version: string; config_json: string; updated_at: string;
    }>;
    response.json(plugins.map(({ config_json, enabled, ...plugin }) => ({
      ...plugin, enabled: Boolean(enabled), config: JSON.parse(config_json)
    })));
  });

  adminRouter.put("/api/tenants/:id/plugins/:slug", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const { id, slug } = request.params;
    const { enabled, version, config: rawConfig } = request.body ?? {};
    if (!instancePattern.test(id) || !slugPattern.test(slug) || typeof enabled !== "boolean") {
      response.status(400).json({ error: "invalid_assignment" });
      return;
    }
    if (!config.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(id) ||
        !config.db.prepare("SELECT 1 FROM plugins WHERE slug = ?").get(slug)) {
      response.status(404).json({ error: "tenant_or_plugin_not_found" });
      return;
    }
    const selectedVersion = typeof version === "string" ? version :
      (config.db.prepare(`
        SELECT version FROM plugin_releases WHERE plugin_slug = ? ORDER BY created_at DESC LIMIT 1
      `).get(slug) as { version: string } | undefined)?.version;
    if (enabled && (!selectedVersion || !versionPattern.test(selectedVersion) ||
        !config.db.prepare("SELECT 1 FROM plugin_releases WHERE plugin_slug = ? AND version = ?")
          .get(slug, selectedVersion))) {
      response.status(400).json({ error: "published_release_required" });
      return;
    }
    let pluginConfig: { apiBaseUrl?: string };
    try {
      pluginConfig = validatePluginConfig(rawConfig ?? {});
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "invalid_configuration" });
      return;
    }
    const transaction = config.db.transaction(() => {
      config.db.prepare(`
        INSERT INTO tenant_plugins (tenant_id, plugin_slug, enabled, version, config_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, plugin_slug) DO UPDATE SET
          enabled = excluded.enabled, version = excluded.version,
          config_json = excluded.config_json, updated_at = excluded.updated_at
      `).run(id, slug, enabled ? 1 : 0, selectedVersion ?? "", JSON.stringify(pluginConfig), new Date().toISOString());
      config.db.prepare("UPDATE tenants SET desired_version = desired_version + 1 WHERE id = ?").run(id);
    });
    transaction();
    recordAudit(config.db, auditActor(response), "tenant.plugin_configured", `${id}/${slug}`, {
      enabled,
      version: selectedVersion ?? null,
      config: pluginConfig
    });
    response.status(200).json({ tenantId: id, slug, enabled, version: selectedVersion ?? null, config: pluginConfig });
  });

  adminRouter.post("/api/plugins/:slug/rollout", (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const { slug } = request.params;
    const { version, tenantIds } = request.body ?? {};
    if (!slugPattern.test(slug) || typeof version !== "string" || !versionPattern.test(version) ||
        !Array.isArray(tenantIds) || tenantIds.length < 1 || tenantIds.length > 1000 ||
        tenantIds.some((id: unknown) => typeof id !== "string" || !instancePattern.test(id))) {
      response.status(400).json({ error: "invalid_rollout" });
      return;
    }
    if (!config.db.prepare("SELECT 1 FROM plugin_releases WHERE plugin_slug = ? AND version = ?")
      .get(slug, version)) {
      response.status(404).json({ error: "release_not_found" });
      return;
    }
    const update = config.db.prepare(`
      UPDATE tenant_plugins SET version = ?, updated_at = ?
      WHERE tenant_id = ? AND plugin_slug = ? AND enabled = 1
    `);
    const bump = config.db.prepare("UPDATE tenants SET desired_version = desired_version + 1 WHERE id = ?");
    const transaction = config.db.transaction(() => {
      for (const id of new Set(tenantIds as string[])) {
        update.run(version, new Date().toISOString(), id, slug);
        bump.run(id);
      }
    });
    transaction();
    recordAudit(config.db, auditActor(response), "release.rolled_out", `${slug}@${version}`, {
      tenants: [...new Set(tenantIds as string[])]
    });
    response.status(200).json({ slug, version, tenantIds: [...new Set(tenantIds as string[])] });
  });

  adminRouter.get("/api/audit", (request, response) => {
    const limitValue = request.query.limit;
    const limit = typeof limitValue === "string" ? Number(limitValue) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      response.status(400).json({ error: "invalid_limit" });
      return;
    }
    response.json(config.db.prepare(`
      SELECT id, actor, action, subject, details_json, created_at
      FROM admin_audit ORDER BY id DESC LIMIT ?
    `).all(limit));
  });
  app.use(adminRouter);

  const instanceAuth = (request: Request, response: Response, next: NextFunction): void => {
    const rawTenantId = request.params.id;
    const tenantId = Array.isArray(rawTenantId) ? rawTenantId[0] : rawTenantId;
    if (!tenantId || !instancePattern.test(tenantId)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const tenant = authenticateInstance(config, request, tenantId);
    if (!tenant) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    response.locals.tenant = tenant;
    next();
  };

  app.get("/api/instances/:id/desired-state", instanceAuth, (request, response) => {
    const tenant = response.locals.tenant as TenantRow;
    const assignments = tenant.enabled ? config.db.prepare(`
      SELECT tp.plugin_slug AS slug, p.name, tp.version, r.digest, tp.config_json
      FROM tenant_plugins tp
      JOIN plugins p ON p.slug = tp.plugin_slug
      JOIN plugin_releases r ON r.plugin_slug = tp.plugin_slug AND r.version = tp.version
      WHERE tp.tenant_id = ? AND tp.enabled = 1
      ORDER BY tp.plugin_slug
    `).all(tenant.id) as Array<{
      slug: string; name: string; version: string; digest: string; config_json: string;
    }> : [];
    const payload = JSON.stringify({
      stateVersion: tenant.desired_version,
      tenantId: tenant.id,
      generatedAt: new Date().toISOString(),
      plugins: assignments.map((plugin) => ({
        slug: plugin.slug,
        name: plugin.name,
        version: plugin.version,
        digest: plugin.digest,
        artifactUrl: `/api/instances/${encodeURIComponent(tenant.id)}/artifacts/${encodeURIComponent(plugin.slug)}/${encodeURIComponent(plugin.version)}`,
        config: JSON.parse(plugin.config_json)
      }))
    });
    response.json({ payload, signature: sign(null, Buffer.from(payload), config.signingKey).toString("base64") });
  });

  app.get("/api/instances/:id/artifacts/:slug/:version", instanceAuth, (request, response) => {
    const tenant = response.locals.tenant as TenantRow;
    const { slug, version } = request.params;
    if (!slugPattern.test(slug) || !versionPattern.test(version)) {
      response.status(404).end();
      return;
    }
    const assigned = config.db.prepare(`
      SELECT r.digest, r.artifact_path
      FROM tenant_plugins tp
      JOIN plugin_releases r ON r.plugin_slug = tp.plugin_slug AND r.version = tp.version
      WHERE tp.tenant_id = ? AND tp.plugin_slug = ? AND tp.version = ? AND tp.enabled = 1
    `).get(tenant.id, slug, version) as ReleaseRow | undefined;
    if (!assigned) {
      response.status(404).end();
      return;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(assigned.artifact_path);
    } catch {
      response.status(404).end();
      return;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== assigned.digest) {
      response.status(500).end();
      return;
    }
    response.setHeader("Content-Type", "application/javascript; charset=utf-8");
    response.setHeader("Cache-Control", "private, max-age=300");
    response.send(bytes);
  });

  app.post("/api/instances/:id/ack", express.json({ limit: "4kb", strict: true }), instanceAuth,
    (request, response) => {
      const tenant = response.locals.tenant as TenantRow;
      const { stateVersion, status } = request.body ?? {};
      if (!Number.isSafeInteger(stateVersion) || stateVersion < 0 ||
          !["applied", "failed"].includes(status)) {
        response.status(400).json({ error: "invalid_acknowledgment" });
        return;
      }
      config.db.prepare(`
        UPDATE tenants SET applied_version = ?, last_status = ?, last_error = NULL WHERE id = ?
      `).run(stateVersion, status, tenant.id);
      response.status(204).end();
    });

  const webPath = resolve(dirname(fileURLToPath(import.meta.url)), "../web-dist");
  app.use(express.static(webPath, { index: false, maxAge: "1h" }));
  app.get("*path", (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.sendFile(join(webPath, "index.html"), (error) => {
      if (error && !response.headersSent) response.status(404).end();
    });
  });
  const errors: ErrorRequestHandler = (error, _request, response, _next) => {
    console.error("plugin platform request failed:", error instanceof Error ? error.message : "unknown error");
    if (!response.headersSent) response.status(500).json({ error: "internal_error" });
  };
  app.use(errors);
  return app;
}

async function main(): Promise<void> {
  const dataDirectory = resolve(process.env.DATA_DIR ?? "/data");
  mkdirSync(dataDirectory, { recursive: true });
  const db = openDatabase(process.env.DB_PATH ?? join(dataDirectory, "platform.sqlite"));
  const hasAdmin = db.prepare("SELECT 1 FROM platform_admin WHERE id = 1").get();
  const adminPasswordFile = process.env.PLATFORM_ADMIN_PASSWORD_FILE;
  await ensurePlatformAdmin(
    db,
    process.env.PLATFORM_ADMIN_USERNAME,
    hasAdmin ? undefined : adminPasswordFile
      ? readFileSync(adminPasswordFile, "utf8").replace(/[\r\n]+$/, "")
      : process.env.PLATFORM_ADMIN_PASSWORD
  );
  const privateKeyPath = process.env.PLATFORM_SIGNING_PRIVATE_KEY_PATH;
  if (!privateKeyPath) throw new Error("PLATFORM_SIGNING_PRIVATE_KEY_PATH is required");
  const signingKey = createPrivateKey(readFileSync(privateKeyPath, "utf8"));
  if (signingKey.asymmetricKeyType !== "ed25519") throw new Error("platform signing key must be Ed25519");
  const appOrigin = new URL(process.env.PLATFORM_APP_ORIGIN ?? "http://localhost:8082").origin;
  const app = createPlatformApp({
    db,
    dataDirectory,
    appOrigin,
    cookieSecure: process.env.COOKIE_SECURE
      ? process.env.COOKIE_SECURE === "true"
      : process.env.NODE_ENV === "production",
    signingKey
  });
  const port = Number(process.env.PORT ?? "8082");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port");
  const server = app.listen(port, "0.0.0.0", () => console.log(`plugin platform listening on port ${port}`));
  const shutdown = (): void => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error("plugin platform startup failed:", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  });
}

export { authenticateInstance, tokenDigestMatches };
