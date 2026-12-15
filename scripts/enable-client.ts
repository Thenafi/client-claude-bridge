// npm run enable-client -- --id p001
import { Directory } from "../src/people.ts";
import { args, db, fail, requireId, slackApi } from "./lib.ts";

const a = args({ id: { type: "string" } });
const id = requireId(a.id);
const client = db();
const rows = (await client.execute({
  sql: `SELECT c.client_user_id, cc.channel_id, cc.channel_name FROM clients c
        JOIN client_channels cc ON c.id = cc.client_id WHERE c.id = ?`, args: [id],
})).rows;
const uid = rows[0]?.client_user_id;
const channels = rows.map((row) => ({ id: String(row.channel_id), name: String(row.channel_name) }));
if (!uid || !(await new Directory().verifyAccess(slackApi(), { clientUserId: String(uid), channels }))) {
  fail("Verify the Slack account and its membership in every assigned channel before enabling this client.");
}
const r = await client.execute({ sql: "UPDATE clients SET enabled = 1 WHERE id = ?", args: [id] });
if (r.rowsAffected !== 1) fail(`No client with id ${id}.`);
console.log(`Enabled ${id}.`);
