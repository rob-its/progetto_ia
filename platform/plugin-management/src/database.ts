import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type PlatformDatabase = Database.Database;

export function openDatabase(path: string): PlatformDatabase {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS platform_admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      poll_key_hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      desired_version INTEGER NOT NULL DEFAULT 0,
      applied_version INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plugins (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plugin_releases (
      plugin_slug TEXT NOT NULL REFERENCES plugins(slug),
      version TEXT NOT NULL,
      digest TEXT NOT NULL,
      artifact_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (plugin_slug, version)
    );
    CREATE TABLE IF NOT EXISTS tenant_plugins (
      tenant_id TEXT NOT NULL REFERENCES tenants(id),
      plugin_slug TEXT NOT NULL REFERENCES plugins(slug),
      enabled INTEGER NOT NULL DEFAULT 1,
      version TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, plugin_slug)
    );
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      subject TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    DELETE FROM admin_sessions WHERE expires_at <= CURRENT_TIMESTAMP;
  `);
  return db;
}
