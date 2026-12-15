import { createClient, type Client as LibsqlClient } from "@libsql/client";

export interface ClientChannel {
  id: string;
  name: string;
}

export interface ClientRecord {
  id: string;
  name: string;
  enabled: boolean;
  clientUserId: string | null;
  timezone: string;
  postAsName: string;
  postAsIconUrl: string | null;
  contextText: string | null;
  channels: ClientChannel[];
}

export type PostedKind = "message" | "file" | "reaction" | "scheduled";

export interface WriteIntent {
  id: string;
  clientId: string;
  channelId: string;
  kind: PostedKind;
  action: "create" | "remove";
  fingerprint: string;
  target: string | null;
}

/** Everything the server needs from storage. Prepared statements only. */
export interface Store {
  findClientByKeyHash(keyHash: string): Promise<ClientRecord | null>;
  beginWrite(intent: WriteIntent): Promise<"reserved" | "pending" | "already_reacted">;
  stageUpload(id: string, fileId: string): Promise<void>;
  acceptWrite(id: string, receipt: string): Promise<void>;
  rejectWrite(id: string): Promise<void>;
  canonicalEmoji(name: string): Promise<string>;
  recordPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string, operation?: string): Promise<void>;
  ownedMessageIds(clientId: string, channelId: string, ids: string[]): Promise<string[]>;
  /** Channels where this client posted the item (empty when it didn't). A ts is unique only per channel. */
  findPosted(clientId: string, kind: PostedKind, slackId: string): Promise<string[]>;
  forgetPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string, operation?: string): Promise<void>;
  /** Ids of everything of one kind this client created in one channel. */
  listPosted(clientId: string, channelId: string, kind: PostedKind): Promise<string[]>;
}

export function openDatabase(url: string, authToken?: string): LibsqlClient {
  return createClient({ url, authToken });
}

export class LibsqlStore implements Store {
  constructor(private readonly db: LibsqlClient) {}

  // A failed finalization is retried on the next ledger access and after restart.
  private readonly receipts = new Set<string>();

  async recoverWrites(): Promise<void> {
    const retrying = [...this.receipts];
    await this.db.execute("DELETE FROM pending_writes WHERE accepted_id IS NOT NULL");
    for (const id of retrying) this.receipts.delete(id);
  }

  async canonicalEmoji(name: string): Promise<string> {
    const base = name.split(":")[0]!;
    const result = await this.db.execute({ sql: "SELECT canonical FROM reaction_aliases WHERE name = ?", args: [base] });
    return String(result.rows[0]?.canonical ?? base) + name.slice(base.length);
  }

  async beginWrite(w: WriteIntent): Promise<"reserved" | "pending" | "already_reacted"> {
    if (this.receipts.size) await this.recoverWrites();
    // Atomic compare-and-set. A preflight lookup alone is insufficient if a
    // different client took over the reaction before this request acquired it.
    const result = await this.db.execute({
      sql: `INSERT INTO pending_writes (id,client_id,channel_id,kind,action,fingerprint,target)
            SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE
              CASE WHEN ?5 = 'remove' THEN EXISTS (
                SELECT 1 FROM posted_items WHERE client_id=?2 AND channel_id=?3 AND kind=?4 AND slack_id=?7
              ) WHEN ?4 = 'reaction' THEN NOT EXISTS (
                SELECT 1 FROM posted_items WHERE channel_id=?3 AND kind='reaction' AND slack_id=?7
              ) ELSE 1 END
            ON CONFLICT DO NOTHING`,
      args: [w.id, w.clientId, w.channelId, w.kind, w.action, w.fingerprint, w.target],
    });
    if (result.rowsAffected === 1) return "reserved";
    if (w.kind === "reaction" && w.action === "create") {
      const existing = await this.db.execute({
        sql: `SELECT 1 FROM posted_items WHERE channel_id=?1 AND kind='reaction' AND slack_id=?2
              AND NOT EXISTS(SELECT 1 FROM pending_writes WHERE channel_id=?1 AND kind='reaction' AND target=?2)`,
        args: [w.channelId, w.target],
      });
      if (existing.rows.length) return "already_reacted";
    }
    return "pending";
  }

  async acceptWrite(id: string, receipt: string): Promise<void> {
    const result = await this.db.execute({
      sql: "UPDATE pending_writes SET accepted_id = ? WHERE id = ? AND (accepted_id IS NULL OR accepted_id = ?)",
      args: [receipt, id, receipt],
    });
    if (result.rowsAffected !== 1) throw new Error("Missing write or conflicting receipt");
    this.receipts.add(id);
  }

  async stageUpload(id: string, fileId: string): Promise<void> {
    const result = await this.db.execute({
      sql: `UPDATE pending_writes SET target = ? WHERE id = ? AND action = 'create'
            AND kind = 'file' AND target IS NULL AND accepted_id IS NULL`,
      args: [fileId, id],
    });
    if (result.rowsAffected !== 1) throw new Error("Upload intent unavailable");
  }

  async rejectWrite(id: string): Promise<void> {
    const result = await this.db.execute({
      sql: "DELETE FROM pending_writes WHERE id = ? AND accepted_id IS NULL",
      args: [id],
    });
    if (result.rowsAffected !== 1) throw new Error("Cannot discard a confirmed or unknown operation");
  }

  private async retireReceipt(id: string): Promise<void> {
    await this.db.execute({ sql: "DELETE FROM pending_writes WHERE id = ? AND accepted_id IS NOT NULL", args: [id] });
    this.receipts.delete(id);
  }

  async findClientByKeyHash(keyHash: string): Promise<ClientRecord | null> {
    // One round trip: the client row plus its channels.
    const rs = await this.db.execute({
      sql: `SELECT c.id, c.name, c.enabled, c.client_user_id, c.timezone, c.post_as_name,
                   c.post_as_icon_url, c.context_text, cc.channel_id, cc.channel_name
              FROM clients c
              LEFT JOIN client_channels cc ON cc.client_id = c.id
             WHERE c.key_hash = ?
             ORDER BY cc.channel_name`,
      args: [keyHash],
    });
    if (rs.rows.length === 0) return null;
    const r = rs.rows[0]!;
    return {
      id: String(r.id),
      name: String(r.name),
      enabled: Number(r.enabled) === 1,
      clientUserId: r.client_user_id == null ? null : String(r.client_user_id),
      timezone: String(r.timezone || "UTC"),
      postAsName: String(r.post_as_name),
      postAsIconUrl: r.post_as_icon_url == null ? null : String(r.post_as_icon_url),
      contextText: r.context_text == null ? null : String(r.context_text),
      channels: rs.rows
        .filter((row) => row.channel_id != null)
        .map((row) => ({ id: String(row.channel_id), name: String(row.channel_name) })),
    };
  }

  async recordPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string, operation?: string): Promise<void> {
    if (operation) return this.retireReceipt(operation);
    await this.db.execute({
      sql: `INSERT INTO posted_items (client_id, channel_id, kind, slack_id) VALUES (?, ?, ?, ?)
            ON CONFLICT(client_id, channel_id, kind, slack_id) DO NOTHING`,
      args: [clientId, channelId, kind, slackId],
    });
  }

  async ownedMessageIds(clientId: string, channelId: string, ids: string[]): Promise<string[]> {
    if (this.receipts.size) await this.recoverWrites();
    const owned: string[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const result = await this.db.execute({
        sql: `SELECT slack_id FROM posted_items WHERE client_id=? AND channel_id=? AND kind='message'
              AND slack_id IN (${chunk.map(() => "?").join(",")})`,
        args: [clientId, channelId, ...chunk],
      });
      owned.push(...result.rows.map((row) => String(row.slack_id)));
    }
    return owned;
  }

  async findPosted(clientId: string, kind: PostedKind, slackId: string): Promise<string[]> {
    if (this.receipts.size) await this.recoverWrites();
    const rs = await this.db.execute({
      sql: `SELECT channel_id FROM posted_items WHERE client_id = ? AND kind = ? AND slack_id = ?`,
      args: [clientId, kind, slackId],
    });
    return rs.rows.map((r) => String(r.channel_id));
  }

  async forgetPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string, operation?: string): Promise<void> {
    if (operation) return this.retireReceipt(operation);
    await this.db.execute({
      sql: `DELETE FROM posted_items WHERE client_id = ? AND channel_id = ? AND kind = ? AND slack_id = ?`,
      args: [clientId, channelId, kind, slackId],
    });
  }

  async listPosted(clientId: string, channelId: string, kind: PostedKind): Promise<string[]> {
    if (this.receipts.size) await this.recoverWrites();
    const rs = await this.db.execute({
      sql: `SELECT slack_id FROM posted_items WHERE client_id = ? AND channel_id = ? AND kind = ?`,
      args: [clientId, channelId, kind],
    });
    return rs.rows.map((r) => String(r.slack_id));
  }
}
