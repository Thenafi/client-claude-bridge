// Operator only. Verify the outcome in Slack independently before resolving an operation.
import { resolvePendingWrite } from "../src/ledger.ts";
import { args, db, fail } from "./lib.ts";

const input = args({ id: { type: "string" }, accepted: { type: "string" }, rejected: { type: "boolean" } });
const listing = input.id === undefined && input.accepted === undefined && !input.rejected;
if (!listing && (!input.id || (input.accepted !== undefined) === Boolean(input.rejected))) {
  fail("Use no arguments to list pending writes, or --id <operation> with --accepted <receipt> or --rejected.");
}
const client = db();
try {
  if (listing) {
    const rows = await client.execute(
      "SELECT id, client_id, channel_id, kind, action, target, accepted_id, created_at FROM pending_writes ORDER BY created_at",
    );
    console.table(rows.rows);
    const conflicts = await client.execute("SELECT * FROM legacy_reaction_conflicts ORDER BY created_at");
    if (conflicts.rows.length) {
      console.log("Conflicting historical reactions have no owner. Review these separately in Slack.");
      console.table(conflicts.rows);
    }
    console.log("Verify completion in Slack before resolving any operation. Never resolve a request in flight.");
  } else {
    await resolvePendingWrite(client, input.id!, input.accepted ?? null);
    console.log("Ownership records reconciled. No Slack action was sent.");
  }
} catch {
  console.error("Could not reconcile. Check the database, operation status, ownership and receipt.");
  process.exitCode = 1;
} finally {
  client.close();
}
