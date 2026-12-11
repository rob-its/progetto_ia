import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { ensurePlatformAdmin } from "../bootstrap.js";
import { openDatabase } from "../database.js";
import { createPlatformApp } from "../server.js";

const appOrigin = "http://127.0.0.1";
const temp = mkdtempSync(join(tmpdir(), "plugin-platform-test-"));
const dataDirectory = join(temp, "data");
const db = openDatabase(join(dataDirectory, "platform.sqlite"));
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let server: Server;
let baseUrl = "";
let cookie = "";

before(async () => {
  await ensurePlatformAdmin(db, "operator", "a sufficiently long test password");
  const app = createPlatformApp({
    db,
    dataDirectory,
    appOrigin,
    cookieSecure: false,
    signingKey: privateKey
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.close();
  await once(server, "close");
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

async function adminRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Cookie", cookie);
  if (init.method && init.method !== "GET") headers.set("Origin", appOrigin);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

test("platform admin, tenants, immutable releases, signed state and key rotation", async () => {
  assert.equal((await fetch(`${baseUrl}/api/tenants`)).status, 401);
  const crossOrigin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify({ username: "operator", password: "a sufficiently long test password" })
  });
  assert.equal(crossOrigin.status, 403);

  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { Origin: appOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ username: "operator", password: "a sufficiently long test password" })
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie?.includes("HttpOnly"));
  assert.ok(setCookie?.includes("SameSite=Strict"));
  cookie = setCookie!.split(";")[0]!;

  const createTenant = await adminRequest("/api/tenants", {
    method: "POST",
    body: JSON.stringify({ name: "Acme Customer" })
  });
  assert.equal(createTenant.status, 201);
  const tenant = await createTenant.json() as { id: string; instanceKey: string };
  assert.match(tenant.id, /^acme-customer-[a-f0-9]+$/);
  assert.ok(tenant.instanceKey.startsWith("instance_"));
  const keyHash = db.prepare("SELECT poll_key_hash FROM tenants WHERE id = ?").get(tenant.id) as
    { poll_key_hash: string };
  assert.equal(keyHash.poll_key_hash, createHash("sha256").update(tenant.instanceKey).digest("hex"));

  const createPlugin = await adminRequest("/api/plugins", {
    method: "POST",
    body: JSON.stringify({ slug: "customer-summary", name: "Customer Summary" })
  });
  assert.equal(createPlugin.status, 201);
  const bundle = "window.customerSummary = true;";
  const publish = await adminRequest("/api/plugins/customer-summary/releases/1.0.0", {
    method: "PUT",
    headers: { "Content-Type": "application/javascript" },
    body: bundle
  });
  assert.equal(publish.status, 201);
  const published = await publish.json() as { digest: string };
  assert.equal(published.digest, createHash("sha256").update(bundle).digest("hex"));
  const duplicateRelease = await adminRequest("/api/plugins/customer-summary/releases/1.0.0", {
    method: "PUT",
    headers: { "Content-Type": "application/javascript" },
    body: bundle
  });
  assert.equal(duplicateRelease.status, 409);

  const assignment = await adminRequest(`/api/tenants/${tenant.id}/plugins/customer-summary`, {
    method: "PUT",
    body: JSON.stringify({
      enabled: true,
      version: "1.0.0",
      config: { apiBaseUrl: "https://api.customer.example" }
    })
  });
  assert.equal(assignment.status, 200);
  const invalidConfig = await adminRequest(`/api/tenants/${tenant.id}/plugins/customer-summary`, {
    method: "PUT",
    body: JSON.stringify({ enabled: true, version: "1.0.0", config: { apiBaseUrl: "javascript:alert(1)" } })
  });
  assert.equal(invalidConfig.status, 400);

  const unauthorizedPoll = await fetch(`${baseUrl}/api/instances/${tenant.id}/desired-state`);
  assert.equal(unauthorizedPoll.status, 401);
  const poll = await fetch(`${baseUrl}/api/instances/${tenant.id}/desired-state`, {
    headers: { Authorization: `Bearer ${tenant.instanceKey}` }
  });
  assert.equal(poll.status, 200);
  const envelope = await poll.json() as { payload: string; signature: string };
  assert.equal(verify(null, Buffer.from(envelope.payload),
    publicKey, Buffer.from(envelope.signature, "base64")), true);
  const desired = JSON.parse(envelope.payload) as {
    stateVersion: number; tenantId: string; plugins: Array<{ slug: string; digest: string }>;
  };
  assert.equal(desired.tenantId, tenant.id);
  assert.equal(desired.plugins[0]?.slug, "customer-summary");
  assert.equal(desired.plugins[0]?.digest, published.digest);

  const artifact = await fetch(`${baseUrl}/api/instances/${tenant.id}/artifacts/customer-summary/1.0.0`, {
    headers: { Authorization: `Bearer ${tenant.instanceKey}` }
  });
  assert.equal(artifact.status, 200);
  assert.equal(await artifact.text(), bundle);

  const rotate = await adminRequest(`/api/tenants/${tenant.id}/rotate-key`, {
    method: "POST",
    body: "{}"
  });
  assert.equal(rotate.status, 200);
  const replacement = (await rotate.json() as { instanceKey: string }).instanceKey;
  assert.equal((await fetch(`${baseUrl}/api/instances/${tenant.id}/desired-state`, {
    headers: { Authorization: `Bearer ${tenant.instanceKey}` }
  })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/instances/${tenant.id}/desired-state`, {
    headers: { Authorization: `Bearer ${replacement}` }
  })).status, 200);

  const disable = await adminRequest(`/api/tenants/${tenant.id}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(disable.status, 204);
  const disabledStateResponse = await fetch(`${baseUrl}/api/instances/${tenant.id}/desired-state`, {
    headers: { Authorization: `Bearer ${replacement}` }
  });
  const disabledEnvelope = await disabledStateResponse.json() as { payload: string; signature: string };
  assert.equal(verify(null, Buffer.from(disabledEnvelope.payload),
    publicKey, Buffer.from(disabledEnvelope.signature, "base64")), true);
  assert.deepEqual((JSON.parse(disabledEnvelope.payload) as { plugins: unknown[] }).plugins, []);
  assert.equal((await adminRequest("/api/audit")).status, 200);
});
