// Applies migrations/*.sql to the Turso database in order, once each.
import { readdirSync, readFileSync } from "node:fs";
import { db } from "./lib.ts";

const client = db();
await client.execute(
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
);
const done = new Set((await client.execute("SELECT name FROM _migrations")).rows.map((r) => String(r.name)));
const files = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort();
for (const f of files) {
  if (done.has(f)) continue;
  await client.executeMultiple(readFileSync(`migrations/${f}`, "utf8"));
  await client.execute({ sql: "INSERT INTO _migrations (name) VALUES (?)", args: [f] });
  console.log(`applied ${f}`);
}
console.log("migrations up to date");
