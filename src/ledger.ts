import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import type { PostedKind, Store, WriteIntent } from "./db.ts";
import { TS_RE } from "./permalink.ts";
import { SlackError } from "./slack.ts";

export const SCHEDULED_ID = /^Q[A-Z0-9]{6,63}$/;
const UNCERTAIN = /^(http_5\d\d|http_408|internal_error|fatal_error|service_unavailable|request_timeout|timeout|unknown_error|write_uncertain)$/;

export function outcomeUnknown(error: unknown): boolean {
  return !(error instanceof SlackError) || UNCERTAIN.test(error.code);
}

/** Both live and manually verified receipts have to match the original intent. */
export function validReceipt(kind: PostedKind, target: string | null, receipt: string): boolean {
  if (typeof receipt !== "string") return false;
  if (target && !target.startsWith("@") && target !== receipt) return false;
  switch (kind) {
    case "message": return TS_RE.test(receipt);
    case "file": return target === receipt && /^F[A-Z0-9]{6,63}$/.test(receipt);
    case "reaction": return target === receipt && /^\d{10}\.\d{6}:[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/.test(receipt);
    case "scheduled": {
      const [id, when, extra] = receipt.split("@");
      if (!id || !SCHEDULED_ID.test(id) || extra !== undefined) return false;
      if (!when) return target === id; // legacy cancellation
      return /^\d{10}$/.test(when) && (target === receipt || target === "@" + when);
    }
  }
}

type Intent = Omit<WriteIntent, "id" | "fingerprint"> & {
  request?: unknown;
  bytes?: Buffer;
  /** Allocating an upload and staging its bytes cannot publish a file. */
  stageFile?: () => Promise<string>;
};

/** Operator recovery never sends to Slack. A conflicting ownership claim rolls back the entire change. */
export async function resolvePendingWrite(client: Client, id: string, receipt: string | null): Promise<void> {
  const tx = await client.transaction("write");
  try {
    const row = (await tx.execute({
      sql: "SELECT kind, target, accepted_id FROM pending_writes WHERE id = ?", args: [id],
    })).rows[0];
    if (!row || (row.accepted_id !== null && row.accepted_id !== receipt)) throw new Error("Missing or confirmed operation");
    if (receipt !== null) {
      if (!validReceipt(row.kind as PostedKind, row.target as string | null, receipt)) throw new Error("Mismatched receipt");
      await tx.execute({ sql: "UPDATE pending_writes SET accepted_id = ? WHERE id = ?", args: [receipt, id] });
    }
    await tx.execute({ sql: "DELETE FROM pending_writes WHERE id = ?", args: [id] });
    await tx.commit();
  } finally {
    tx.close();
  }
}

/** Only the final Slack mutation belongs in submit. Never replay it on transport or storage failure. */
export async function performWrite(store: Store, intent: Intent, submit: (target: string | null) => Promise<string>) {
  const { request, bytes, stageFile, ...item } = intent;
  const { clientId, channelId, kind, action } = item;
  const digest = createHash("sha256").update(JSON.stringify(request ?? item.target));
  if (bytes) digest.update(bytes);
  const id = randomUUID();
  const acquired = await store.beginWrite({ ...item, id, fingerprint: digest.digest("hex") });
  if (acquired === "already_reacted") throw new SlackError("already_reacted", "The bot has already reacted.");
  if (acquired === "pending") {
    throw new SlackError("write_pending", "An earlier operation is pending or this item already has an owner. Do not retry. Ask the workspace team to verify it.");
  }
  let receipt: string;
  try {
    if (stageFile) {
      try {
        item.target = await stageFile();
        if (!validReceipt("file", item.target, item.target)) throw new Error("Invalid staging ID");
        await store.stageUpload(id, item.target);
      } catch {
        throw new SlackError("staging_failed", "The upload could not be prepared. No file was shared.");
      }
    }
    receipt = await submit(item.target);
    if (!validReceipt(kind, item.target, receipt)) throw new Error("Missing or invalid Slack receipt");
  } catch (e) {
    if (outcomeUnknown(e)) {
      throw new SlackError("write_uncertain", `Slack may have processed this action. Do not retry. Ask the workspace team to verify operation ${id}.`);
    }
    // A definitive rejection never conveys ownership. Failed cleanup leaves the intent locked.
    try {
      await store.rejectWrite(id);
    } catch {
      throw new SlackError("write_pending", `Slack rejected this action. Do not retry until the workspace team checks operation ${id}.`);
    }
    throw e;
  }

  try {
    // Checkpoint first so a process interruption during finalization is recoverable.
    try {
      await store.acceptWrite(id, receipt);
    } catch {
      await store.acceptWrite(id, receipt);
    }
    if (action === "create") await store.recordPosted(clientId, channelId, kind, receipt, id);
    else await store.forgetPosted(clientId, channelId, kind, receipt, id);
    return { receipt, warning: "" };
  } catch {
    return {
      receipt,
      warning: ` Slack accepted this action. Do not retry. Ownership tracking needs verification by the workspace team (operation ${id}, receipt ${receipt}).`,
    };
  }
}
