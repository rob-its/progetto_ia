import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { openDatabase } from "../database.js";
import { reconcileOnce } from "../updater.js";

const temp = mkdtempSync(join(tmpdir(), "customer-updater-test-"));
const dataDirectory = join(temp, "data");
const db = openDatabase(join(dataDirectory, "app.sqlite"));
const instanceId = "customer-1";
const instanceKey = `instance_${"A".repeat(43)}`;
const pluginBytes = Buffer.from("window.referencePlugin = true;");
const pluginDigest = createHash("sha256").update(pluginBytes).digest("hex");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let platform: Server;
let platformUrl = "";
let manifestPayload = "";
let manifestSignature = "";
let artifactBytes = pluginBytes;
let artifactRequests = 0;
let acknowledgments = 0;
let seenAuth = "";
let manifestArtifactVersion = "1.0.0";

before(async () => {
  platform = createServer((request, response) => {
    seenAuth = request.headers.authorization ?? "";
    if (request.url === `/api/instances/${instanceId}/desired-state`) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ payload: manifestPayload, signature: manifestSignature }));
      return;
    }
    if (request.url === `/api/instances/${instanceId}/artifacts/sample-plugin/${manifestArtifactVersion}`) {
      artifactRequests += 1;
      response.writeHead(200, { "Content-Type": "application/javascript" });
      response.end(artifactBytes);
      return;
    }
    if (request.url === `/api/instances/${instanceId}/ack`) {
      acknowledgments += 1;
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  platform.listen(0, "127.0.0.1");
  await once(platform, "listening");
  platformUrl = `http://127.0.0.1:${(platform.address() as { port: number }).port}`;
  setManifest(2, pluginDigest);
});

after(async () => {
  platform.close();
  await once(platform, "close");
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

function setManifest(stateVersion: number, digest: string, version = "1.0.0"): void {
  manifestArtifactVersion = version;
  manifestPayload = JSON.stringify({
    stateVersion,
    tenantId: instanceId,
    generatedAt: new Date().toISOString(),
    plugins: [{
      slug: "sample-plugin",
      name: "Sample Plugin",
      version,
      digest,
      artifactUrl: `/api/instances/${instanceId}/artifacts/sample-plugin/${version}`,
      config: { apiBaseUrl: "https://data.example.test" }
    }]
  });
  manifestSignature = sign(null, Buffer.from(manifestPayload), privateKey).toString("base64");
}

function config() {
  return {
    instanceId,
    instanceKey,
    platformUrl,
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    dataDirectory,
    db
  };
}

test("poller verifies signed desired state and artifact digest before atomic activation", async () => {
  await reconcileOnce(config());
  const plugin = db.prepare("SELECT slug, version, digest FROM plugin_state WHERE slug = ?")
    .get("sample-plugin") as { slug: string; version: string; digest: string } | undefined;
  assert.deepEqual(plugin, { slug: "sample-plugin", version: "1.0.0", digest: pluginDigest });
  assert.equal(readFileSync(join(dataDirectory, "plugins", "sample-plugin", "1.0.0", "bundle.js")).toString(),
    pluginBytes.toString());
  assert.equal(seenAuth, `Bearer ${instanceKey}`);
  assert.equal(acknowledgments, 1);
});

test("poller rejects altered signatures and does not change installed state", async () => {
  const previousSignature = manifestSignature;
  manifestSignature = Buffer.alloc(64).toString("base64");
  await assert.rejects(reconcileOnce(config()), /signature verification failed/);
  manifestSignature = previousSignature;
  const result = db.prepare("SELECT version FROM instance_state WHERE id = 1").get() as { version: number };
  assert.equal(result.version, 2);
});

test("poller rejects an artifact whose bytes do not match the signed digest", async () => {
  setManifest(3, "0".repeat(64), "1.0.1");
  artifactBytes = Buffer.from("window.modified = true;");
  await assert.rejects(reconcileOnce(config()), /digest verification/);
  const result = db.prepare("SELECT version FROM instance_state WHERE id = 1").get() as { version: number };
  assert.equal(result.version, 2);
  setManifest(3, pluginDigest, "1.0.1");
  artifactBytes = pluginBytes;
});
