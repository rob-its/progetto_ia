import argon2 from "argon2";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "./database.js";

async function main(): Promise<void> {
  const dataDirectory = process.env.DATA_DIR ?? "/data";
  const databasePath = process.env.DB_PATH ?? join(dataDirectory, "platform.sqlite");
  const passwordFile = process.env.NEW_PASSWORD_FILE;
  if (!passwordFile) throw new Error("NEW_PASSWORD_FILE must point to a protected mounted password file");
  const password = readFileSync(passwordFile, "utf8").replace(/[\r\n]+$/, "");
  if (password.length < 16 || password.length > 1024) {
    throw new Error("new administrator password must be between 16 and 1024 characters");
  }
  const db = openDatabase(databasePath);
  try {
    const admin = db.prepare("SELECT id FROM platform_admin WHERE id = 1").get();
    if (!admin) throw new Error("platform administrator has not been initialized");
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const transaction = db.transaction(() => {
      db.prepare("UPDATE platform_admin SET password_hash = ? WHERE id = 1").run(passwordHash);
      db.prepare("DELETE FROM admin_sessions").run();
    });
    transaction();
    console.log("Platform administrator password updated; existing sessions were revoked.");
  } finally {
    db.close();
  }
}

void main().catch((error: unknown) => {
  console.error("platform administrator password reset failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
