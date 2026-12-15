// npm run add-client -- --id p001 --name "Pat Doe" --channel C0123456789[:p001-lakeview] \
//   --user U0123456789 --post-as "Pat's Claude" --timezone America/New_York [--context "..."] [--icon-url https://...]
import { generateKey, hashKey } from "../src/auth.ts";
import { Directory } from "../src/people.ts";
import { args, connectorUrl, db, fail, requireId, slackApi } from "./lib.ts";

const a = args({
  id: { type: "string" },
  name: { type: "string" },
  channel: { type: "string", multiple: true },
  user: { type: "string" },
  "post-as": { type: "string" },
  timezone: { type: "string" },
  context: { type: "string" },
  "icon-url": { type: "string" },
});
const id = requireId(a.id);
if (!a.name) fail("--name is required.");
if (!a.channel?.length) fail("--channel is required (repeatable).");
if (!a["post-as"]) fail("--post-as is required.");
const tz = a.timezone ?? "America/New_York";
try {
  new Intl.DateTimeFormat("en-US", { timeZone: tz });
} catch {
  fail(`Unknown timezone ${tz}.`);
}
if (!a.user || !/^[UW][A-Z0-9]+$/.test(a.user)) fail("--user must be a Slack user id like U0123456789.");
if (a["icon-url"] && !/^https:\/\//.test(a["icon-url"])) fail("--icon-url must be https.");

const client = db();
const key = generateKey();
const url = connectorUrl(key);
const slack = slackApi();
const channels: { id: string; name: string }[] = [];
for (const spec of a.channel) {
  const [cid, cname] = spec.split(":");
  if (!cid || !/^[CG][A-Z0-9]{6,}$/.test(cid)) fail(`Bad channel "${spec}". Use C0123ABC or C0123ABC:channel-name.`);
  const channel = (await slack.call("conversations.info", { channel: cid })).channel;
  const name = channel?.name;
  if (!name || channel.id !== cid || !channel.is_member || channel.is_archived) fail("Invite the bot to an active channel first.");
  if (cname && name !== cname) fail("The supplied channel name does not match Slack.");
  if (channels.some((item) => item.id === cid || item.name === name)) fail("Duplicate channel id or name.");
  channels.push({ id: cid, name });
}

const existing = await client.execute({ sql: "SELECT 1 FROM clients WHERE id = ?", args: [id] });
if (existing.rows.length) fail(`Client ${id} already exists. Use rotate-key or edit it in the database.`);

if (!(await new Directory().verifyAccess(slack, { clientUserId: a.user, channels }))) {
  fail("The requested user must be an active member of every assigned channel.");
}
await client.batch(
  [
    {
      sql: `INSERT INTO clients (id, key_hash, name, enabled, client_user_id, timezone, post_as_name, post_as_icon_url, context_text)
            VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      args: [id, hashKey(key), a.name, a.user ?? null, tz, a["post-as"], a["icon-url"] ?? null, a.context ?? null],
    },
    ...channels.map((c) => ({
      sql: "INSERT INTO client_channels (client_id, channel_id, channel_name) VALUES (?, ?, ?)",
      args: [id, c.id, c.name],
    })),
  ],
  "write",
);

console.log(`Added client ${id} (${a.name}) with channels: ${channels.map((c) => `#${c.name}`).join(", ")}`);
console.log("\nConnector URL (shown once; the server keeps only its hash):\n");
process.stdout.write(`  ${url}\n\n`);
