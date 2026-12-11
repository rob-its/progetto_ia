import argon2 from "argon2";
import type { PlatformDatabase } from "./database.js";

export async function ensurePlatformAdmin(
  db: PlatformDatabase,
  username: string | undefined,
  password: string | undefined
): Promise<void> {
  const existing = db.prepare("SELECT id FROM platform_admin WHERE id = 1").get();
  if (existing) return;
  if (!username || !password) {
    throw new Error("PLATFORM_ADMIN_USERNAME and PLATFORM_ADMIN_PASSWORD are required for first startup");
  }
  if (!/^[A-Za-z0-9._@+-]{3,100}$/.test(username)) {
    throw new Error("PLATFORM_ADMIN_USERNAME must be 3-100 safe characters");
  }
  if (password.length < 16 || password.length > 1024) {
    throw new Error("PLATFORM_ADMIN_PASSWORD must be between 16 and 1024 characters");
  }
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  db.prepare(`
    INSERT INTO platform_admin (id, username, password_hash, created_at)
    VALUES (1, ?, ?, ?)
  `).run(username, passwordHash, new Date().toISOString());
}
