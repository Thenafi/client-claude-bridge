// npm run list-clients   (never prints keys or hashes)
import { db } from "./lib.ts";

const rs = await db().execute(`
  SELECT c.id, c.name, c.enabled, c.timezone, c.post_as_name, c.client_user_id, c.created_at,
         (SELECT group_concat('#' || channel_name || ' (' || channel_id || ')', ', ')
            FROM client_channels WHERE client_id = c.id) AS channels,
         (SELECT count(*) FROM posted_items WHERE client_id = c.id) AS posted
    FROM clients c ORDER BY c.id`);
if (rs.rows.length === 0) console.log("No clients.");
for (const r of rs.rows) {
  console.log(
    `${r.id}  ${r.enabled ? "enabled " : "DISABLED"}  ${r.name}  user=${r.client_user_id ?? "-"}  tz=${r.timezone}\n` +
      `    posts as: ${r.post_as_name}\n    channels: ${r.channels ?? "(none)"}\n    posted items: ${r.posted}  created: ${r.created_at}`,
  );
}
