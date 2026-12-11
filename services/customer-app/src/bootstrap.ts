import argon2 from "argon2";
import type { AppDatabase } from "./database.js";

export async function ensureCustomerAccount(
  db: AppDatabase,
  username: string | undefined,
  password: string | undefined
): Promise<void> {
  const existing = db.prepare("SELECT id FROM customer_account WHERE id = 1").get();
  if (existing) return;
  if (!username || !password) {
    throw new Error("INITIAL_CUSTOMER_USERNAME and INITIAL_CUSTOMER_PASSWORD are required for first startup");
  }
  if (!/^[A-Za-z0-9._@+-]{3,100}$/.test(username)) {
    throw new Error("INITIAL_CUSTOMER_USERNAME must be 3-100 safe characters");
  }
  if (password.length < 12 || password.length > 1024) {
    throw new Error("INITIAL_CUSTOMER_PASSWORD must be between 12 and 1024 characters");
  }
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  db.prepare(`
    INSERT INTO customer_account (id, username, password_hash, created_at)
    VALUES (1, ?, ?, ?)
  `).run(username, passwordHash, new Date().toISOString());
}
