import argon2 from "argon2";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import type { AppDatabase } from "./database.js";
import { openDatabase } from "./database.js";
import { ensureCustomerAccount } from "./bootstrap.js";
import { startPoller } from "./updater.js";

const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const maxDataResponseBytes = 2 * 1024 * 1024;
const resourceParameters: Record<string, readonly string[]> = {
  customers: ["limit", "offset", "name"],
  orders: ["limit", "offset", "customer_id", "status"],
  invoices: ["limit", "offset", "order_id", "status"]
};
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type CustomerConfig = {
  db: AppDatabase;
  dataDirectory: string;
  appOrigin: string;
  cookieSecure: boolean;
  customerApiUrl?: string;
  customerApiKey?: string;
};

type LoginAttempt = { count: number; resetAt: number };

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function secretFromEnv(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
  return process.env[name];
}

function readCookie(request: Request, name: string): string | undefined {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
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

function validOrigin(config: CustomerConfig, request: Request, response: Response): boolean {
  if (request.get("origin") !== config.appOrigin) {
    response.status(403).json({ error: "invalid_origin" });
    return false;
  }
  return true;
}

function requestIp(request: Request): string {
  return request.socket.remoteAddress ?? "unknown";
}

function createLoginLimiter() {
  const attempts = new Map<string, LoginAttempt>();
  return (key: string): boolean => {
    const now = Date.now();
    const attempt = attempts.get(key);
    if (!attempt || attempt.resetAt <= now) {
      attempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
      return true;
    }
    if (attempt.count >= 5) return false;
    attempt.count += 1;
    if (attempts.size > 10_000) {
      for (const [candidate, item] of attempts) {
        if (item.resetAt <= now) attempts.delete(candidate);
      }
    }
    return true;
  };
}

function setSessionCookie(response: Response, token: string, secure: boolean): void {
  response.cookie("customer_session", token, {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/",
    maxAge: sessionLifetimeMs
  });
}

function clearSessionCookie(response: Response, secure: boolean): void {
  response.clearCookie("customer_session", {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/"
  });
}

function authenticated(db: AppDatabase, config: CustomerConfig) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const token = readCookie(request, "customer_session");
    if (!token || token.length > 128) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const session = db.prepare(`
      SELECT s.token_hash, a.username
      FROM customer_sessions s
      JOIN customer_account a ON a.id = 1
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(hashToken(token), new Date().toISOString()) as { token_hash: string; username: string } | undefined;
    if (!session) {
      clearSessionCookie(response, config.cookieSecure);
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    response.locals.username = session.username;
    next();
  };
}

function validApiBase(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    if (url.pathname !== "/" && url.pathname !== "") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function readPluginStates(db: AppDatabase) {
  return db.prepare(`
    SELECT slug, name, version, digest, config_json, state_version
    FROM plugin_state ORDER BY name, slug
  `).all() as Array<{
    slug: string;
    name: string;
    version: string;
    digest: string;
    config_json: string;
    state_version: number;
  }>;
}

function pluginHtml(slug: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="same-origin">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${slug}</title></head>
<body><div id="root"></div><script src="/plugins/${slug}/bundle.js"></script></body></html>`;
}

function responseHeadersForPlugin(response: Response): void {
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'"
  );
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader("Cache-Control", "no-store");
}

async function readLimitedBody(response: globalThis.Response, maximum: number): Promise<Buffer> {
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
      throw new Error("response_too_large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function fetchData(
  config: CustomerConfig,
  plugin: { config_json: string },
  resource: string,
  rawQuery: unknown
): Promise<{ status: number; data?: unknown; error?: string }> {
  if (!Object.hasOwn(resourceParameters, resource)) return { status: 400, error: "unsupported_resource" };
  if (!rawQuery || typeof rawQuery !== "object" || Array.isArray(rawQuery)) {
    return { status: 400, error: "invalid_query" };
  }
  const queryObject = rawQuery as Record<string, unknown>;
  const allowed = resourceParameters[resource]!;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(queryObject)) {
    if (!allowed.includes(key) || typeof value !== "string" || value.length > 200) {
      return { status: 400, error: "invalid_query" };
    }
    query.set(key, value);
  }
  let configuredBase: unknown;
  try {
    configuredBase = JSON.parse(plugin.config_json).apiBaseUrl;
  } catch {
    return { status: 502, error: "invalid_plugin_configuration" };
  }
  const baseUrl = configuredBase === undefined || configuredBase === null
    ? validApiBase(config.customerApiUrl)
    : validApiBase(configuredBase);
  if (configuredBase !== undefined && configuredBase !== null && !baseUrl) {
    return { status: 502, error: "invalid_plugin_configuration" };
  }
  if (!baseUrl || !config.customerApiKey) return { status: 503, error: "data_api_not_configured" };
  const url = new URL(`/v1/${resource}`, baseUrl);
  url.search = query.toString();
  try {
    const upstream = await fetch(url, {
      headers: { Authorization: `Bearer ${config.customerApiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000)
    });
    const length = Number(upstream.headers.get("content-length") ?? 0);
    if (length > maxDataResponseBytes) return { status: 502, error: "data_api_response_too_large" };
    const body = (await readLimitedBody(upstream, maxDataResponseBytes)).toString("utf8");
    if (!upstream.ok) return { status: 502, error: "data_api_request_failed" };
    try {
      return { status: 200, data: JSON.parse(body) };
    } catch {
      return { status: 502, error: "invalid_data_api_response" };
    }
  } catch (error) {
    return {
      status: 502,
      error: error instanceof Error && error.message === "response_too_large"
        ? "data_api_response_too_large"
        : "data_api_unavailable"
    };
  }
}

export function createCustomerApp(config: CustomerConfig): express.Express {
  const app = express();
  const loginAllowed = createLoginLimiter();
  const requireSession = authenticated(config.db, config);
  app.disable("x-powered-by");
  app.use((_request, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Frame-Options", "SAMEORIGIN");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
    next();
  });
  app.use(express.json({ limit: "16kb", strict: true }));

  app.get("/healthz", (_request, response) => response.status(200).json({ status: "ok" }));

  app.post("/api/login", async (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const ip = requestIp(request);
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
    const account = config.db.prepare(
      "SELECT username, password_hash FROM customer_account WHERE id = 1"
    ).get() as { username: string; password_hash: string } | undefined;
    const matches = account
      ? await argon2.verify(account.password_hash, password).catch(() => false)
      : false;
    if (!account || account.username !== username || !matches) {
      response.status(401).json({ error: "invalid_credentials" });
      return;
    }
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    config.db.prepare(`
      INSERT INTO customer_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)
    `).run(hashToken(token), now.toISOString(), new Date(now.getTime() + sessionLifetimeMs).toISOString());
    setSessionCookie(response, token, config.cookieSecure);
    response.status(200).json({ username: account.username });
  });

  app.post("/api/logout", requireSession, (request, response) => {
    if (!validOrigin(config, request, response)) return;
    const token = readCookie(request, "customer_session");
    if (token) config.db.prepare("DELETE FROM customer_sessions WHERE token_hash = ?").run(hashToken(token));
    clearSessionCookie(response, config.cookieSecure);
    response.status(204).end();
  });

  app.get("/api/me", requireSession, (_request, response) => {
    response.json({ username: response.locals.username });
  });

  app.get("/api/plugins", requireSession, (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json(readPluginStates(config.db).map((plugin) => ({
      slug: plugin.slug,
      name: plugin.name,
      version: plugin.version
    })));
  });

  app.get("/api/plugin-data/:slug/:resource", requireSession, async (request, response) => {
    const { slug, resource } = request.params;
    if (!slugPattern.test(slug)) {
      response.status(404).json({ error: "not_found" });
      return;
    }
    const plugin = config.db.prepare("SELECT config_json FROM plugin_state WHERE slug = ?").get(slug) as
      { config_json: string } | undefined;
    if (!plugin) {
      response.status(403).json({ error: "plugin_not_enabled" });
      return;
    }
    const query: Record<string, string> = {};
    for (const [key, values] of Object.entries(request.query)) {
      if (typeof values !== "string") {
        response.status(400).json({ error: "invalid_query" });
        return;
      }
      query[key] = values;
    }
    const result = await fetchData(config, plugin, resource, query);
    response.setHeader("Cache-Control", "no-store");
    response.status(result.status).json(result.status === 200 ? result.data : { error: result.error });
  });

  app.get("/plugins/:slug", requireSession, (request, response) => {
    const { slug } = request.params;
    if (!slugPattern.test(slug) || !config.db.prepare("SELECT 1 FROM plugin_state WHERE slug = ?").get(slug)) {
      response.status(404).end();
      return;
    }
    responseHeadersForPlugin(response);
    response.type("html").send(pluginHtml(slug));
  });

  app.get("/plugins/:slug/bundle.js", requireSession, (request, response) => {
    const { slug } = request.params;
    const plugin = config.db.prepare("SELECT version FROM plugin_state WHERE slug = ?").get(slug) as
      { version: string } | undefined;
    if (!slugPattern.test(slug) || !plugin) {
      response.status(404).end();
      return;
    }
    responseHeadersForPlugin(response);
    const bundlePath = join(config.dataDirectory, "plugins", slug, plugin.version, "bundle.js");
    response.type("application/javascript").sendFile(bundlePath, (error) => {
      if (error && !response.headersSent) response.status(404).end();
    });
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
    console.error("customer application request failed:", error instanceof Error ? error.message : "unknown error");
    if (response.headersSent) return;
    response.status(500).json({ error: "internal_error" });
  };
  app.use(errors);
  return app;
}

export type PollConfig = {
  instanceId: string;
  instanceKey: string;
  platformUrl: string;
  publicKey: string;
  dataDirectory: string;
  db: AppDatabase;
};

function pollConfigFromEnv(db: AppDatabase, dataDirectory: string): PollConfig | undefined {
  const values = {
    instanceId: process.env.INSTANCE_ID,
    instanceKey: secretFromEnv("INSTANCE_KEY"),
    platformUrl: process.env.PLATFORM_URL,
    publicKey: process.env.PLATFORM_PUBLIC_KEY
  };
  const configured = Object.values(values).filter(Boolean).length;
  if (configured === 0) return undefined;
  if (configured !== 4) {
    throw new Error("INSTANCE_ID, INSTANCE_KEY, PLATFORM_URL, and PLATFORM_PUBLIC_KEY must be configured together");
  }
  const platformUrl = validApiBase(values.platformUrl) ?? (() => {
    try {
      const url = new URL(values.platformUrl!);
      return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.origin : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!platformUrl) throw new Error("PLATFORM_URL must be an HTTP(S) origin without credentials or a path");
  if (!slugPattern.test(values.instanceId!)) throw new Error("INSTANCE_ID must be a safe slug");
  if (values.instanceKey!.length < 40) throw new Error("INSTANCE_KEY must be a high-entropy secret");
  return {
    instanceId: values.instanceId!,
    instanceKey: values.instanceKey!,
    platformUrl,
    publicKey: values.publicKey!,
    dataDirectory,
    db
  };
}

async function main(): Promise<void> {
  const dataDirectory = resolve(process.env.DATA_DIR ?? "/data");
  mkdirSync(dataDirectory, { recursive: true });
  const db = openDatabase(process.env.DB_PATH ?? join(dataDirectory, "customer-app.sqlite"));
  const hasCustomerAccount = db.prepare("SELECT 1 FROM customer_account WHERE id = 1").get();
  await ensureCustomerAccount(
    db,
    process.env.INITIAL_CUSTOMER_USERNAME,
    hasCustomerAccount ? undefined : secretFromEnv("INITIAL_CUSTOMER_PASSWORD")
  );
  const appOrigin = process.env.APP_ORIGIN ?? "http://localhost:8081";
  const config: CustomerConfig = {
    db,
    dataDirectory,
    appOrigin: new URL(appOrigin).origin,
    cookieSecure: process.env.COOKIE_SECURE
      ? process.env.COOKIE_SECURE === "true"
      : process.env.NODE_ENV === "production",
    customerApiUrl: process.env.CUSTOMER_API_URL,
    customerApiKey: secretFromEnv("CUSTOMER_API_KEY")
  };
  const pollConfig = pollConfigFromEnv(db, dataDirectory);
  const pollInterval = Number(process.env.POLL_INTERVAL_MS ?? "60000");
  if (pollConfig && (!Number.isSafeInteger(pollInterval) || pollInterval < 10_000 ||
      pollInterval > 24 * 60 * 60 * 1000)) {
    throw new Error("POLL_INTERVAL_MS must be between 10000 and 86400000");
  }
  const app = createCustomerApp(config);
  const port = Number(process.env.PORT ?? "8081");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port");
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`customer application listening on port ${port}`);
  });
  const stopPoller = pollConfig
    ? startPoller(pollConfig, pollInterval)
    : () => undefined;
  const shutdown = (): void => {
    stopPoller();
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
    console.error("customer application startup failed:", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  });
}

export { fetchData, pollConfigFromEnv };
