export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A Slack error turned into something a person (or Claude) can act on. */
export class SlackError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SlackError";
  }
}

const FRIENDLY: Record<string, string> = {
  not_in_channel: "The bot is not in this channel. Ask the workspace team to invite it.",
  channel_not_found: "Slack can't find that channel, or the bot can't see it.",
  thread_not_found: "No thread with that ts in this channel.",
  message_not_found: "No message with that ts in this channel.",
  cant_update_message: "Slack won't let the bot edit that message.",
  cant_delete_message: "Slack won't let the bot delete that message.",
  edit_window_closed: "The edit window for that message has closed.",
  file_not_found: "Slack can't find that file, or the bot can't see it.",
  file_deleted: "That file has been deleted.",
  is_archived: "The channel is archived.",
  msg_too_long: "The message is too long for Slack (max 40,000 characters).",
  no_text: "The message text is empty.",
  ratelimited: "Slack is rate limiting the bot. Try again in a minute.",
  invalid_auth: "The server's Slack token is invalid. Tell the workspace team.",
  token_revoked: "The server's Slack token was revoked. Tell the workspace team.",
  account_inactive: "The server's Slack token is inactive. Tell the workspace team.",
  missing_scope: "The Slack app is missing a permission for this.",
  restricted_action: "Workspace settings don't allow this action.",
  invalid_ts_latest: "Invalid 'until' time.",
  invalid_ts_oldest: "Invalid 'since' time.",
  invalid_cursor: "That cursor is invalid or has expired. Start again without a cursor.",
  user_not_found: "Slack can't find that user.",
  invalid_name: "Slack doesn't know that emoji.",
  too_many_reactions: "That message has too many reactions.",
  time_in_past: "That time is in the past.",
  time_too_far: "Slack can only schedule up to 120 days ahead.",
  invalid_scheduled_message_id: "No scheduled message with that id (it may have been sent already).",
  restricted_too_many: "Slack won't allow more scheduled messages right now.",
};

export function friendlySlackError(code: string, needed?: string): SlackError {
  let msg = FRIENDLY[code] ?? `Slack returned an error: ${code}.`;
  if (code === "missing_scope" && needed) msg += ` Needed scope: ${needed}.`;
  return new SlackError(code, `${msg} (slack: ${code})`);
}

export interface SlackCallOptions {
  /** Send as JSON body instead of form-encoded. */
  json?: boolean;
  /** Epoch ms after which we give up instead of waiting out a 429. */
  deadline?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Thin Slack Web API client for the bot token. Honors 429 Retry-After.
 * Counts calls so long scans can stop at a cap.
 */
export class SlackApi {
  calls = 0;
  private workspaceUrl: string | null = null;

  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl = "https://slack.com/api/",
  ) {}

  async call<T = any>(method: string, params: Record<string, unknown> = {}, opts: SlackCallOptions = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.calls++;
      let body: string;
      let contentType: string;
      if (opts.json) {
        body = JSON.stringify(params);
        contentType = "application/json; charset=utf-8";
      } else {
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null) continue;
          form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
        }
        body = form.toString();
        contentType = "application/x-www-form-urlencoded";
      }
      const res = await this.fetchImpl(this.baseUrl + method, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": contentType },
        body,
      });
      if (res.status === 429) {
        const retryAfter = Math.max(1, Number(res.headers.get("retry-after")) || 1);
        const waitMs = retryAfter * 1000;
        const tooLate = opts.deadline !== undefined && Date.now() + waitMs > opts.deadline;
        if (attempt >= 3 || tooLate) {
          throw new SlackError("ratelimited", `Slack is rate limiting the bot (retry after ${retryAfter}s). (slack: ratelimited)`);
        }
        await sleep(waitMs);
        continue;
      }
      if (!res.ok) throw new SlackError(`http_${res.status}`, `Slack API HTTP ${res.status} on ${method}.`);
      const data = (await res.json()) as any;
      if (!data.ok) throw friendlySlackError(String(data.error ?? "unknown_error"), data.needed);
      return data as T;
    }
  }

  /** e.g. https://example.slack.com/ (cached) */
  async getWorkspaceUrl(): Promise<string> {
    if (!this.workspaceUrl) {
      const r = await this.call<{ url: string }>("auth.test");
      this.workspaceUrl = r.url;
    }
    return this.workspaceUrl;
  }

  /** Download a private file URL with the bot token. */
  async download(url: string, maxBytes: number): Promise<Buffer> {
    const u = new URL(url);
    if (u.protocol !== "https:" || !(u.hostname === "files.slack.com" || u.hostname.endsWith(".slack.com"))) {
      throw new SlackError("bad_file_url", "Refusing to download a file from outside Slack.");
    }
    this.calls++;
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.token}` }, redirect: "follow" });
    if (!res.ok) throw new SlackError(`http_${res.status}`, `File download failed (HTTP ${res.status}).`);
    const ct = res.headers.get("content-type") ?? "";
    if (ct.startsWith("text/html")) {
      throw new SlackError("download_html", "Slack returned a login page instead of the file; the bot may lack files:read.");
    }
    const len = Number(res.headers.get("content-length"));
    if (len && len > maxBytes) throw new SlackError("too_large", `File is larger than ${maxBytes} bytes.`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new SlackError("too_large", `File is larger than ${maxBytes} bytes.`);
    return buf;
  }

  /** Upload raw bytes to a URL from files.getUploadURLExternal. */
  async uploadBytes(uploadUrl: string, bytes: Uint8Array, filename: string): Promise<void> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)]), filename);
    this.calls++;
    const res = await this.fetchImpl(uploadUrl, { method: "POST", body: form });
    if (!res.ok) throw new SlackError(`http_${res.status}`, `File upload failed (HTTP ${res.status}).`);
  }
}
