// Applies migrations/*.sql to the Turso database in order, once each.
import { LibsqlStore } from "../src/db.ts";
import { applyMigrations } from "../src/migrations.ts";
import { db } from "./lib.ts";

const client = db();
try {
  for (const file of await applyMigrations(client)) console.log(`applied ${file}`);
  await new LibsqlStore(client).recoverWrites();
  console.log("migrations up to date");
} finally {
  client.close();
}
