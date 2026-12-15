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

/** Everything the server needs from storage. Prepared statements only. */
export interface Store {
  findClientByKeyHash(keyHash: string): Promise<ClientRecord | null>;
  recordPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string): Promise<void>;
  /** Channels where this client posted the item (empty when it didn't). A ts is unique only per channel. */
  findPosted(clientId: string, kind: PostedKind, slackId: string): Promise<string[]>;
  forgetPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string): Promise<void>;
  /** Ids of everything of one kind this client created in one channel. */
  listPosted(clientId: string, channelId: string, kind: PostedKind): Promise<string[]>;
}

export function openDatabase(url: string, authToken?: string): LibsqlClient {
  return createClient({ url, authToken });
}

export class LibsqlStore implements Store {
  constructor(private readonly db: LibsqlClient) {}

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

  async recordPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string): Promise<void> {
    await this.db.execute({
      sql: `INSERT OR IGNORE INTO posted_items (client_id, channel_id, kind, slack_id) VALUES (?, ?, ?, ?)`,
      args: [clientId, channelId, kind, slackId],
    });
  }

  async findPosted(clientId: string, kind: PostedKind, slackId: string): Promise<string[]> {
    const rs = await this.db.execute({
      sql: `SELECT channel_id FROM posted_items WHERE client_id = ? AND kind = ? AND slack_id = ?`,
      args: [clientId, kind, slackId],
    });
    return rs.rows.map((r) => String(r.channel_id));
  }

  async forgetPosted(clientId: string, channelId: string, kind: PostedKind, slackId: string): Promise<void> {
    await this.db.execute({
      sql: `DELETE FROM posted_items WHERE client_id = ? AND channel_id = ? AND kind = ? AND slack_id = ?`,
      args: [clientId, channelId, kind, slackId],
    });
  }

  async listPosted(clientId: string, channelId: string, kind: PostedKind): Promise<string[]> {
    const rs = await this.db.execute({
      sql: `SELECT slack_id FROM posted_items WHERE client_id = ? AND channel_id = ? AND kind = ?`,
      args: [clientId, channelId, kind],
    });
    return rs.rows.map((r) => String(r.slack_id));
  }
}
