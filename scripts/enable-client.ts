// npm run enable-client -- --id p001
import { args, db, fail, requireId } from "./lib.ts";

const a = args({ id: { type: "string" } });
const id = requireId(a.id);
const r = await db().execute({ sql: "UPDATE clients SET enabled = 1 WHERE id = ?", args: [id] });
if (r.rowsAffected !== 1) fail(`No client with id ${id}.`);
console.log(`Enabled ${id}.`);
