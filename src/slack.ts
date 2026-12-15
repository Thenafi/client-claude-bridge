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
  if (!Object.hasOwn(FRIENDLY, code)) return new SlackError(code, "Slack could not complete the request.");
  let msg = FRIENDLY[code]!;
  if (code === "missing_scope" && needed && /^[a-z_:,]{1,80}$/.test(needed)) msg += ` Needed scope: ${needed}.`;
  return new SlackError(code, `${msg} (slack: ${code})`);
}

export interface SlackCallOptions {
  /** Send as JSON body instead of form-encoded. */
  json?: boolean;
  /** Epoch ms after which we give up instead of waiting out a 429. */
  deadline?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One budget spans history, replies, retries and display-name lookups. */
export interface ScanBudget {
  deadline: number;
  remaining: number;
  cut: boolean;
}

export class SlackApi {
  calls = 0;
  private workspace?: Promise<{ url: string; bot_id?: string; user_id?: string }>;
  private budget?: ScanBudget;

  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl = "https://slack.com/api/",
  ) {}

  /** The HTTP handler creates a fresh SlackApi per POST. Never leak limits to a later operation. */
  async withBudget<T>(ms: number, calls: number, work: (budget: ScanBudget) => Promise<T>): Promise<T> {
    if (this.budget) throw new Error("A scan is already in progress.");
    this.budget = { deadline: Date.now() + ms, remaining: calls, cut: false };
    try {
      return await work(this.budget);
    } finally {
      this.budget = undefined;
    }
  }

  private limitError(): SlackError {
    if (this.budget) this.budget.cut = true;
    return new SlackError("scan_limit", "Slack request time or call limit reached.");
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}, opts: SlackCallOptions = {}): Promise<T> {
    const form = new URLSearchParams();
    if (!opts.json) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      }
    }
    const body = opts.json ? JSON.stringify(params) : form.toString();
    const contentType = opts.json ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded";
    const deadline = Math.min(opts.deadline ?? Infinity, this.budget?.deadline ?? Infinity, Date.now() + 30_000);
    for (let attempt = 0; ; attempt++) {
      const timeout = deadline - Date.now();
      if (timeout <= 0 || (this.budget && this.budget.remaining <= 0)) throw this.limitError();
      if (this.budget) this.budget.remaining--;
      this.calls++;
      const signal = AbortSignal.timeout(Math.ceil(timeout));
      try {
        const res = await this.fetchImpl(this.baseUrl + method, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": contentType },
          body, signal, redirect: "error",
        });
        if (res.status === 429) {
          await res.body?.cancel();
          const retryAfter = Math.max(1, Number(res.headers.get("retry-after")) || 1);
          const waitMs = retryAfter * 1000;
          if (attempt >= 3 || Date.now() + waitMs >= deadline || this.budget?.remaining === 0) {
            if (this.budget) this.budget.cut = true;
            throw friendlySlackError("ratelimited");
          }
          await sleep(waitMs);
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new SlackError(`http_${res.status}`, `Slack API HTTP ${res.status} on ${method}.`);
        }
        const data = (await res.json()) as any;
        if (!data.ok) {
          if (data.error === "ratelimited" && this.budget) this.budget.cut = true;
          throw friendlySlackError(String(data.error ?? "unknown_error"), data.needed);
        }
        return data as T;
      } catch (e) {
        if (this.budget && signal.aborted) throw this.limitError();
        throw e;
      }
    }
  }

  private identity() {
    return this.workspace ??= this.call<{ url: string; bot_id?: string; user_id?: string }>("auth.test").catch((e) => {
      this.workspace = undefined;
      throw e;
    });
  }

  async getWorkspaceUrl(): Promise<string> {
    return (await this.identity()).url;
  }

  async getBotId(): Promise<string | null> {
    return (await this.identity()).bot_id || null;
  }

  async getBotUserId(): Promise<string | null> {
    return (await this.identity()).user_id || null;
  }

  /** Stop the transfer on overflow even for compressed or chunked responses. */
  async download(url: string, maxBytes: number): Promise<Buffer> {
    const u = new URL(url);
    if (u.protocol !== "https:" || !u.hostname.endsWith(".slack.com") || u.username || u.password || u.port) {
      throw new SlackError("bad_file_url", "Refusing to download a file from outside Slack.");
    }
    this.calls++;
    const res = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${this.token}` }, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const reader = res.body?.getReader();
    const tooLarge = new SlackError("too_large", `File is larger than ${maxBytes} bytes.`);
    try {
      if (!res.ok || !reader) throw new SlackError(`http_${res.status}`, `File download failed (HTTP ${res.status}).`);
      if (res.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
        throw new SlackError("download_html", "Slack returned a login page instead of the file.");
      }
      if (Number(res.headers.get("content-length")) > maxBytes) throw tooLarge;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw tooLarge;
        chunks.push(value);
      }
      return Buffer.concat(chunks, size);
    } finally {
      await reader?.cancel().catch(() => {});
    }
  }

  /** Upload raw bytes to a URL from files.getUploadURLExternal. */
  async uploadBytes(uploadUrl: string, bytes: Uint8Array, filename: string): Promise<void> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)]), filename);
    this.calls++;
    const res = await this.fetchImpl(uploadUrl, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new SlackError(`http_${res.status}`, `File upload failed (HTTP ${res.status}).`);
  }
}
