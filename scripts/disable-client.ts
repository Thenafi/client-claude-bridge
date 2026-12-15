// npm run disable-client -- --id p001
import { args, db, fail, requireId } from "./lib.ts";

const a = args({ id: { type: "string" } });
const id = requireId(a.id);
const r = await db().execute({ sql: "UPDATE clients SET enabled = 0 WHERE id = ?", args: [id] });
if (r.rowsAffected !== 1) fail(`No client with id ${id}.`);
console.log(`Disabled ${id}. Its URL now gets 401.`);
