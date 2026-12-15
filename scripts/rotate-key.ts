// npm run rotate-key -- --id p001   (the old URL stops working immediately)
import { generateKey, hashKey } from "../src/auth.ts";
import { args, connectorUrl, db, fail, requireId } from "./lib.ts";

const a = args({ id: { type: "string" } });
const id = requireId(a.id);
const client = db();
const key = generateKey();
const url = connectorUrl(key);
const r = await client.execute({ sql: "UPDATE clients SET key_hash = ? WHERE id = ?", args: [hashKey(key), id] });
if (r.rowsAffected !== 1) fail(`No client with id ${id}.`);
process.stdout.write(`New key for ${id}. The old URL no longer works.\n\n  ${url}\n\n`);
