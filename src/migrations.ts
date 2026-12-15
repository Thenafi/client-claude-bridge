import type { Client } from "@libsql/client";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

async function acquireWriteLock(client: Client) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.transaction("write");
    } catch (e) {
      // Remote libSQL queues writers. A local connection can instead signal contention.
      const code = (e as { code?: string }).code;
      if (attempt >= 6 || !code || !["TRANSACTION_ACTIVE", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(code)) throw e;
      await sleep(20 * 2 ** attempt);
    }
  }
}

/** Hold a write lock from the marker check through the schema change and its marker. */
export async function applyMigrations(client: Client, directory = "migrations"): Promise<string[]> {
  const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
  const tx = await acquireWriteLock(client);
  try {
    await tx.execute(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    );
    const done = new Set((await tx.execute("SELECT name FROM _migrations")).rows.map((row) => String(row.name)));
    const pending = files.filter((name) => !done.has(name));
    for (const name of pending) {
      await tx.executeMultiple(readFileSync(join(directory, name), "utf8"));
      await tx.execute({ sql: "INSERT INTO _migrations (name) VALUES (?)", args: [name] });
    }
    await tx.commit();
    return pending;
  } finally {
    // libSQL rolls back an uncommitted transaction on close.
    tx.close();
  }
}
