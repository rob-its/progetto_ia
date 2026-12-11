import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import argon2 from "argon2";
import { after, before, test } from "node:test";
import { openDatabase } from "../database.js";
import { createCustomerApp } from "../server.js";

const appOrigin = "http://127.0.0.1";
const customerApiKey = "customer-data-api-key-for-test";
const temp = mkdtempSync(join(tmpdir(), "customer-app-test-"));
const db = openDatabase(join(temp, "app.sqlite"));
let mockApi: Server;
let mockApiUrl = "";
let appServer: Server;
let appUrl = "";
let cookie = "";
let upstreamAuthorization = "";

before(async () => {
  const passwordHash = await argon2.hash("correct horse battery staple", { type: argon2.argon2id });
  db.prepare(`
    INSERT INTO customer_account (id, username, password_hash, created_at)
    VALUES (1, 'customer', ?, ?)
  `).run(passwordHash, new Date().toISOString());
  mockApi = createServer((request, response) => {
    upstreamAuthorization = request.headers.authorization ?? "";
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      data: [{ id: 1, name: "Ada Lovelace" }],
      pagination: { limit: 1, offset: 0 }
    }));
  });
  mockApi.listen(0, "127.0.0.1");
  await once(mockApi, "listening");
  const mockPort = (mockApi.address() as { port: number }).port;
  mockApiUrl = `http://127.0.0.1:${mockPort}`;
  db.prepare(`
    INSERT INTO plugin_state (slug, name, version, digest, config_json, state_version, installed_at)
    VALUES ('sample-plugin', 'Sample Plugin', '1.0.0', ?, ?, 1, ?)
  `).run("a".repeat(64), JSON.stringify({ apiBaseUrl: mockApiUrl }), new Date().toISOString());

  const app = createCustomerApp({
    db,
    dataDirectory: temp,
    appOrigin,
    cookieSecure: false,
    customerApiUrl: mockApiUrl,
    customerApiKey
  });
  appServer = app.listen(0, "127.0.0.1");
  await once(appServer, "listening");
  appUrl = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
});

after(async () => {
  appServer.close();
  mockApi.close();
  await Promise.all([once(appServer, "close"), once(mockApi, "close")]);
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

async function login(): Promise<void> {
  const response = await fetch(`${appUrl}/api/login`, {
    method: "POST",
    headers: { Origin: appOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ username: "customer", password: "correct horse battery staple" })
  });
  assert.equal(response.status, 200);
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie?.includes("HttpOnly"));
  assert.ok(setCookie?.includes("SameSite=Strict"));
  cookie = setCookie!.split(";")[0]!;
}

test("customer app protects private routes and rejects cross-origin login", async () => {
  const privateResponse = await fetch(`${appUrl}/api/plugins`);
  assert.equal(privateResponse.status, 401);

  const badOrigin = await fetch(`${appUrl}/api/login`, {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify({ username: "customer", password: "correct horse battery staple" })
  });
  assert.equal(badOrigin.status, 403);
});

test("customer can sign in and see only enabled plugins", async () => {
  await login();
  const response = await fetch(`${appUrl}/api/plugins`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.deepEqual(await response.json(), [{ slug: "sample-plugin", name: "Sample Plugin", version: "1.0.0" }]);
});

test("plugin data is proxied through fixed API resources without exposing the API key", async () => {
  await login();
  const response = await fetch(`${appUrl}/api/plugin-data/sample-plugin/customers?limit=1`, {
    headers: { Cookie: cookie }
  });
  assert.equal(response.status, 200);
  assert.equal(upstreamAuthorization, `Bearer ${customerApiKey}`);
  assert.deepEqual(await response.json(), {
    data: [{ id: 1, name: "Ada Lovelace" }],
    pagination: { limit: 1, offset: 0 }
  });

  const unsupported = await fetch(
    `${appUrl}/api/plugin-data/sample-plugin/customers?sql=select%20*`,
    { headers: { Cookie: cookie } }
  );
  assert.equal(unsupported.status, 400);
});

test("plugin bundles are served only for authenticated enabled plugins with a restrictive CSP", async () => {
  const response = await fetch(`${appUrl}/plugins/sample-plugin`);
  assert.equal(response.status, 401);
  const authorized = await fetch(`${appUrl}/plugins/sample-plugin`, { headers: { Cookie: cookie } });
  assert.equal(authorized.status, 200);
  assert.match(authorized.headers.get("content-security-policy") ?? "", /connect-src 'none'/);
  assert.match(await authorized.text(), /bundle\.js/);
});
