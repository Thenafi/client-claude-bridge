import type { ClientChannel, ClientRecord, Store } from "./db.ts";
import {
  collectUserIds,
  formatMessage,
  renderSlackText,
  visibleAttachments,
  type RenderContext,
  type SlackMessage,
} from "./format.ts";
import { buildPermalink, parsePermalink, TS_RE } from "./permalink.ts";
import type { Directory, Person } from "./people.ts";
import { SlackError, type SlackApi } from "./slack.ts";
import { threadVersion, type ThreadCache } from "./threads.ts";
import { isoInTz, parseTimeInput } from "./time.ts";

/** A request the client is not allowed to make. Shown to Claude as a tool error. */
export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

export interface Limits {
  /** Wall-clock budget for one search_messages call. */
  searchBudgetMs: number;
  /** Max Slack API calls for one search_messages call. */
  searchMaxCalls: number;
  /** Max top-level messages a search scans. */
  searchMaxMessages: number;
}

export const DEFAULT_LIMITS: Limits = { searchBudgetMs: 25_000, searchMaxCalls: 400, searchMaxMessages: 5_000 };

export interface Deps {
  slack: SlackApi;
  store: Store;
  directory: Directory;
  threads: ThreadCache;
  limits?: Partial<Limits>;
  /** Optional media helpers (injected so tests don't need sharp/pdf). */
  media?: Media;
}

export interface Media {
  fitImage(bytes: Buffer, mimetype: string, maxBase64Bytes: number): Promise<{ data: Buffer; mimeType: string } | null>;
  pdfText(bytes: Buffer): Promise<{ pages: number; text: string }>;
}

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

const MAX_TEXT_OUT = 100_000;
const MAX_IMAGE_B64 = 5 * 1024 * 1024;
const MAX_UPLOAD = 10 * 1024 * 1024;
const FILE_ID_RE = /^F[A-Z0-9]{6,}$/;
const TEXT_TYPES = new Set([
  "text", "csv", "tsv", "json", "markdown", "xml", "html", "yaml", "javascript", "typescript",
  "python", "sql", "shell", "post", "plain", "log",
]);

export class ClientService {
  readonly limits: Limits;

  constructor(
    readonly client: ClientRecord,
    private readonly deps: Deps,
  ) {
    const given = Object.fromEntries(Object.entries(deps.limits ?? {}).filter(([, v]) => v !== undefined));
    this.limits = { ...DEFAULT_LIMITS, ...given };
  }

  private get slack() {
    return this.deps.slack;
  }

  private get allowedChannels(): ReadonlySet<string> {
    return new Set(this.client.channels.map((c) => c.id));
  }

  // ---------- guards ----------

  /** Picks a channel by name from this client's own list. Raw channel IDs are never accepted. */
  resolveChannel(name?: string): ClientChannel {
    const chans = this.client.channels;
    if (chans.length === 0) throw new GuardError("No channels are set up for this connector.");
    if (name === undefined || name === "") {
      if (chans.length === 1) return chans[0]!;
      throw new GuardError(`Say which channel: ${chans.map((c) => c.name).join(", ")}.`);
    }
    const wanted = name.trim().replace(/^#/, "").toLowerCase();
    const hit = chans.find((c) => c.name.toLowerCase() === wanted);
    if (!hit) throw new GuardError(`Unknown channel "${name}". Your channels: ${chans.map((c) => c.name).join(", ")}.`);
    return hit;
  }

  /** The client's channel with this id, or a refusal that does not reveal anything about it. */
  assertChannelId(channelId: string): ClientChannel {
    const hit = this.client.channels.find((c) => c.id === channelId);
    if (!hit) throw new GuardError("That link or item is not in your channel, so this connector can't open it.");
    return hit;
  }

  private assertTs(ts: string, what = "ts"): string {
    const t = ts.trim();
    if (!TS_RE.test(t)) throw new GuardError(`Invalid ${what} "${ts}". It looks like 1734260000.123456.`);
    return t;
  }

  /** The parent ts of a thread containing `ts`, confirmed to exist in `channelId`. */
  async threadParent(channelId: string, ts: string): Promise<SlackMessage> {
    try {
      const r = await this.slack.call("conversations.replies", { channel: channelId, ts, limit: 1 });
      const first = (r.messages ?? [])[0] as SlackMessage | undefined;
      if (!first) throw new GuardError("No thread with that ts in your channel.");
      return first;
    } catch (e) {
      if (e instanceof SlackError && (e.code === "thread_not_found" || e.code === "message_not_found")) {
        throw new GuardError("No message or thread with that ts in your channel.");
      }
      throw e;
    }
  }

  /** Channel ids a file is shared to, from files.info. */
  static fileChannels(file: any): Set<string> {
    const ids = new Set<string>();
    for (const scope of ["public", "private"]) {
      const shares = file?.shares?.[scope];
      if (shares && typeof shares === "object") for (const id of Object.keys(shares)) ids.add(id);
    }
    for (const k of ["channels", "groups"]) if (Array.isArray(file?.[k])) for (const id of file[k]) ids.add(String(id));
    return ids;
  }

  /** files.info, but only for files shared to one of this client's channels. */
  async guardedFileInfo(fileId: string): Promise<{ file: any; channel: ClientChannel }> {
    if (!FILE_ID_RE.test(fileId)) throw new GuardError(`Invalid file id "${fileId}". It looks like F0123ABCD.`);
    let file: any;
    try {
      file = (await this.slack.call("files.info", { file: fileId, count: 0 })).file;
    } catch (e) {
      if (e instanceof SlackError && e.code === "file_not_found") throw new GuardError("That file is not in your channel.");
      throw e;
    }
    const shared = ClientService.fileChannels(file);
    const channel = this.client.channels.find((c) => shared.has(c.id));
    if (!channel) throw new GuardError("That file is not in your channel, so this connector can't open it.");
    return { file, channel };
  }

  /**
   * Only items this client posted through the connector can be edited or deleted.
   * A message ts is unique only within one channel, so for multi-channel clients the
   * channel name settles any ambiguity.
   */
  async assertOwnPost(kind: "message" | "file", slackId: string, channelName?: string): Promise<ClientChannel> {
    let channelIds = (await this.deps.store.findPosted(this.client.id, kind, slackId)).filter((id) =>
      this.client.channels.some((c) => c.id === id),
    );
    if (channelName) {
      const wanted = this.resolveChannel(channelName).id;
      channelIds = channelIds.filter((id) => id === wanted);
    }
    if (channelIds.length > 1) {
      throw new GuardError(`That ts matches posts in more than one of your channels; say which channel.`);
    }
    const channelId = channelIds[0];
    if (!channelId) {
      throw new GuardError(
        kind === "message"
          ? `You can only edit or delete messages posted through this connector as '${this.client.postAsName}'.`
          : `You can only delete files uploaded through this connector as '${this.client.postAsName}'.`,
      );
    }
    return this.assertChannelId(channelId);
  }

  // ---------- rendering ----------

  private async renderCtx(channelId: string, msgs: SlackMessage[], deadline?: number): Promise<RenderContext> {
    const people = await this.deps.directory.many(this.slack, collectUserIds(msgs), deadline);
    const botNames = new Map<string, string>();
    for (const m of msgs) {
      if (m.bot_id && !m.username && !m.bot_profile?.name && !botNames.has(m.bot_id)) {
        botNames.set(m.bot_id, await this.deps.directory.botName(this.slack, m.bot_id, deadline));
      }
    }
    return {
      allowedChannels: this.allowedChannels,
      tz: this.client.timezone,
      workspaceUrl: await this.slack.getWorkspaceUrl(),
      channelId,
      userNames: new Map([...people].map(([id, p]) => [id, p.name])),
      botUsers: new Set([...people].filter(([, p]) => p.isBot).map(([id]) => id)),
      botNames,
    };
  }

  private async render(channelId: string, msgs: SlackMessage[], inThread = false): Promise<string> {
    if (msgs.length === 0) return "";
    const ctx = await this.renderCtx(channelId, msgs);
    return msgs.map((m) => formatMessage(m, ctx, { inThread })).join("\n\n");
  }

  private channelHeader(ch: ClientChannel): string {
    return this.client.channels.length > 1 ? `#${ch.name}\n` : "";
  }

  // ---------- messages ----------

  async readMessages(a: { channel?: string; since?: string; until?: string; limit?: number; cursor?: string }) {
    const ch = this.resolveChannel(a.channel);
    const tz = this.client.timezone;
    const limit = Math.min(Math.max(a.limit ?? 50, 1), 200);
    const r = await this.slack.call("conversations.history", {
      channel: ch.id,
      oldest: a.since ? parseTimeInput(a.since, tz) : undefined,
      latest: a.until ? parseTimeInput(a.until, tz) : undefined,
      limit,
      cursor: a.cursor || undefined,
    });
    // history includes "also sent to channel" replies; keep top-level only.
    const msgs = (r.messages as SlackMessage[]).filter((m) => !m.thread_ts || m.thread_ts === m.ts);
    const next = r.response_metadata?.next_cursor;
    const body = (await this.render(ch.id, msgs)) || "No messages in that range.";
    return `${this.channelHeader(ch)}${body}${next ? `\n\n(more: call again with cursor="${next}")` : ""}`;
  }

  async readThread(a: { channel?: string; thread_ts?: string; permalink?: string; cursor?: string }) {
    let ch: ClientChannel;
    let ts: string;
    if (a.permalink) {
      const p = parsePermalink(a.permalink);
      if (!p) throw new GuardError("That doesn't look like a Slack message link.");
      ch = this.assertChannelId(p.channelId);
      ts = p.threadTs ?? p.ts;
    } else if (a.thread_ts) {
      ch = this.resolveChannel(a.channel);
      ts = this.assertTs(a.thread_ts, "thread_ts");
    } else {
      throw new GuardError("Give thread_ts or permalink.");
    }
    let r: any;
    try {
      r = await this.slack.call("conversations.replies", { channel: ch.id, ts, limit: 100, cursor: a.cursor || undefined });
    } catch (e) {
      if (e instanceof SlackError && e.code === "thread_not_found") throw new GuardError("No thread with that ts in your channel.");
      throw e;
    }
    const msgs = r.messages as SlackMessage[];
    const parentTs = msgs[0]?.thread_ts ?? msgs[0]?.ts ?? ts;
    // Slack repeats the parent on later pages; show it once.
    const shown = a.cursor ? msgs.filter((m) => m.ts !== parentTs) : msgs;
    const next = r.response_metadata?.next_cursor;
    const parent = msgs.find((m) => m.ts === parentTs);
    const total = parent?.reply_count;
    const head = `${this.channelHeader(ch)}Thread ${parentTs}${total !== undefined ? ` (${total} replies)` : ""}${a.cursor ? ", continued" : ""}:\n\n`;
    return `${head}${await this.render(ch.id, shown, true)}${next ? `\n\n(more replies: call again with cursor="${next}")` : "\n\n(end of thread)"}`;
  }

  async getMessage(a: { permalink: string }) {
    const p = parsePermalink(a.permalink);
    if (!p) throw new GuardError("That doesn't look like a Slack message link.");
    const ch = this.assertChannelId(p.channelId);
    let msg: SlackMessage | undefined;
    if (p.threadTs && p.threadTs !== p.ts) {
      const r = await this.slack.call("conversations.replies", {
        channel: ch.id, ts: p.threadTs, oldest: p.ts, latest: p.ts, inclusive: true, limit: 10,
      });
      msg = (r.messages as SlackMessage[]).find((m) => m.ts === p.ts);
    } else {
      const r = await this.slack.call("conversations.history", {
        channel: ch.id, oldest: p.ts, latest: p.ts, inclusive: true, limit: 1,
      });
      msg = (r.messages as SlackMessage[]).find((m) => m.ts === p.ts);
      if (!msg) {
        // A reply linked without ?thread_ts=
        try {
          const rr = await this.slack.call("conversations.replies", { channel: ch.id, ts: p.ts, limit: 200 });
          msg = (rr.messages as SlackMessage[]).find((m) => m.ts === p.ts);
        } catch {
          /* fall through */
        }
      }
    }
    if (!msg) throw new GuardError("No message at that link in your channel (it may have been deleted).");
    return this.channelHeader(ch) + (await this.render(ch.id, [msg]));
  }

  async searchMessages(a: { channel?: string; query: string; since?: string; from?: string }) {
    const ch = this.resolveChannel(a.channel);
    const tz = this.client.timezone;
    const words = a.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) throw new GuardError("Give at least one search word.");
    const fromQ = a.from?.trim().replace(/^@/, "").toLowerCase() || null;
    const oldest = parseTimeInput(a.since || "90d", tz);
    const start = Date.now();
    const deadline = start + this.limits.searchBudgetMs;
    const callsAtStart = this.slack.calls;
    const outOfBudget = () =>
      Date.now() > deadline || this.slack.calls - callsAtStart >= this.limits.searchMaxCalls;
    const cutReasons: string[] = [];

    // 1. top-level messages in the window
    const top: SlackMessage[] = [];
    let cursor: string | undefined;
    do {
      if (outOfBudget()) {
        cutReasons.push("ran out of time while reading channel history");
        break;
      }
      const r = await this.slack.call(
        "conversations.history",
        { channel: ch.id, oldest, limit: 200, cursor },
        { deadline },
      );
      top.push(...(r.messages as SlackMessage[]).filter((m) => !m.thread_ts || m.thread_ts === m.ts));
      cursor = r.response_metadata?.next_cursor || undefined;
      if (top.length >= this.limits.searchMaxMessages) {
        cutReasons.push(`stopped after ${top.length} top-level messages`);
        break;
      }
    } while (cursor);

    // 2. thread replies, newest activity first, from cache where unchanged
    const threads = top
      .filter((m) => (m.reply_count ?? 0) > 0 && m.latest_reply && Number(m.latest_reply) >= oldest)
      .sort((x, y) => Number(y.latest_reply) - Number(x.latest_reply));
    const replies: SlackMessage[] = [];
    let scanned = 0;
    let fromCache = 0;
    let skipped = 0;
    for (const t of threads) {
      const version = threadVersion(t);
      const cached = this.deps.threads.get(ch.id, t.ts, version);
      if (cached) {
        replies.push(...cached);
        scanned++;
        fromCache++;
        continue;
      }
      if (outOfBudget()) {
        cutReasons.push(`searched replies in ${scanned} of ${threads.length} threads (time/API budget reached)`);
        break;
      }
      try {
        const got = await this.fetchAllReplies(ch.id, t.ts, deadline);
        if (version) this.deps.threads.set(ch.id, t.ts, version, got);
        replies.push(...got);
        scanned++;
      } catch (e) {
        if (e instanceof SlackError && e.code === "ratelimited") {
          cutReasons.push(`searched replies in ${scanned} of ${threads.length} threads (Slack rate limit)`);
          break;
        }
        if (e instanceof SlackError && (e.code === "thread_not_found" || e.code === "message_not_found")) {
          // The thread was deleted mid-scan: skip it, keep the other results.
          this.deps.threads.delete(ch.id, t.ts);
          skipped++;
          continue;
        }
        throw e;
      }
    }

    // 3. filter
    const all = [...top, ...replies.filter((m) => Number(m.ts) >= oldest)];
    const haystack = (m: SlackMessage, names: Map<string, string>) =>
      [
        renderSlackText(m.text ?? "", names),
        ...visibleAttachments(m, this.allowedChannels).shown.map((x) => `${x.title ?? ""} ${x.text ?? x.fallback ?? ""}`),
        ...(m.files ?? []).map((f) => `${f.name ?? ""} ${f.title ?? ""}`),
      ]
        .join(" ")
        .toLowerCase();
    // Cheap pass without names; a message with a mention stays in, since a name could supply a word.
    const noNames = new Map<string, string>();
    const candidates = all.filter((m) => /<@[UW]/.test(m.text ?? "") || words.every((w) => haystack(m, noNames).includes(w)));
    // Names only for candidates, and never past the budget (plus a short grace for this step).
    const ctx = await this.renderCtx(ch.id, candidates, Math.max(deadline, Date.now() + 3000));
    const hits = candidates.filter((m) => {
      const author = (m.username || m.bot_profile?.name || (m.user ? ctx.userNames.get(m.user) : "") || "").toLowerCase();
      if (fromQ && !author.includes(fromQ)) return false;
      return words.every((w) => haystack(m, ctx.userNames).includes(w));
    });
    hits.sort((x, y) => Number(y.ts) - Number(x.ts));
    const shown = hits.slice(0, 40);

    const summary =
      `Searched ${top.length} messages and replies in ${scanned} of ${threads.length} threads since ` +
      `${isoInTz(oldest, tz).slice(0, 10)} (${fromCache} threads from cache${skipped ? `, ${skipped} deleted during the scan` : ""}). ` +
      `${hits.length} match${hits.length === 1 ? "" : "es"}${hits.length > shown.length ? `, showing the newest ${shown.length}` : ""}.` +
      (cutReasons.length ? `\nCUT OFF: ${cutReasons.join("; ")}. Results may be incomplete; narrow 'since' or search again (finished threads are cached).` : "");
    const body = shown.map((m) => formatMessage(m, ctx, {})).join("\n\n");
    return `${this.channelHeader(ch)}${summary}${body ? `\n\n${body}` : ""}`;
  }

  private async fetchAllReplies(channelId: string, ts: string, deadline: number): Promise<SlackMessage[]> {
    const out: SlackMessage[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.slack.call("conversations.replies", { channel: channelId, ts, limit: 200, cursor }, { deadline });
      out.push(...(r.messages as SlackMessage[]).filter((m) => m.ts !== ts));
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out;
  }

  /** Escape Slack control characters and turn "@Name" for channel members into real mentions. */
  async toSlackText(channelId: string, text: string): Promise<string> {
    let out = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (!out.includes("@")) return out;
    const members = await this.deps.directory.channelMembers(this.slack, channelId);
    return mentionize(out, members);
  }

  async sendMessage(a: { channel?: string; text: string; thread_ts?: string; also_send_to_channel?: boolean }) {
    const ch = this.resolveChannel(a.channel);
    if (!a.text.trim()) throw new GuardError("The message text is empty.");
    let threadTs: string | undefined;
    if (a.thread_ts) {
      const parent = await this.threadParent(ch.id, this.assertTs(a.thread_ts, "thread_ts"));
      threadTs = parent.thread_ts ?? parent.ts;
    }
    const r = await this.slack.call("chat.postMessage", {
      channel: ch.id,
      text: await this.toSlackText(ch.id, a.text),
      thread_ts: threadTs,
      reply_broadcast: threadTs && a.also_send_to_channel ? true : undefined,
      username: this.client.postAsName,
      icon_url: this.client.postAsIconUrl ?? undefined,
    });
    await this.deps.store.recordPosted(this.client.id, ch.id, "message", r.ts);
    const link = buildPermalink(await this.slack.getWorkspaceUrl(), ch.id, r.ts, threadTs);
    return `Posted as '${this.client.postAsName}'${threadTs ? " in the thread" : ""}. ts ${r.ts}\n${link}`;
  }

  async editMessage(a: { ts: string; text: string; channel?: string }) {
    const ts = this.assertTs(a.ts);
    const ch = await this.assertOwnPost("message", ts, a.channel);
    if (!a.text.trim()) throw new GuardError("The new text is empty. Use delete_message to remove a message.");
    await this.slack.call("chat.update", { channel: ch.id, ts, text: await this.toSlackText(ch.id, a.text) });
    return `Edited message ${ts}.`;
  }

  async deleteMessage(a: { ts: string; channel?: string }) {
    const ts = this.assertTs(a.ts);
    const ch = await this.assertOwnPost("message", ts, a.channel);
    try {
      await this.slack.call("chat.delete", { channel: ch.id, ts });
    } catch (e) {
      if (!(e instanceof SlackError && e.code === "message_not_found")) throw e;
    }
    await this.deps.store.forgetPosted(this.client.id, ch.id, "message", ts);
    return `Deleted message ${ts}.`;
  }

  // ---------- files ----------

  async listFiles(a: { channel?: string; since?: string; type?: string }) {
    const ch = this.resolveChannel(a.channel);
    const tz = this.client.timezone;
    const files: any[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await this.slack.call("files.list", {
        channel: ch.id,
        ts_from: a.since ? parseTimeInput(a.since, tz) : undefined,
        types: a.type && a.type !== "all" ? a.type : undefined,
        count: 100,
        page,
      });
      files.push(...(r.files ?? []));
      if (!r.paging || page >= r.paging.pages) break;
    }
    if (files.length === 0) return "No files found.";
    files.sort((x, y) => Number(y.created) - Number(x.created));
    const people = await this.deps.directory.many(this.slack, files.map((f) => f.user).filter(Boolean));
    const lines = files.map((f) => {
      const who = people.get(f.user)?.name ?? f.user ?? "unknown";
      return `${isoInTz(f.created, tz)} · ${f.name ?? f.title} (${f.id}) · ${f.filetype ?? f.mimetype} · ${fmtSize(f.size)} · by ${who}\n${f.permalink ?? ""}`;
    });
    return `${this.channelHeader(ch)}${files.length} files:\n\n${lines.join("\n\n")}`;
  }

  private fileMeta(f: any, author: string): string {
    return [
      `${f.name ?? f.title} (${f.id})`,
      `title: ${f.title ?? ""}`,
      `type: ${f.filetype ?? ""} ${f.mimetype ?? ""}`.trim(),
      `size: ${fmtSize(f.size)}`,
      `created: ${isoInTz(f.created, this.client.timezone)} by ${author}`,
      f.permalink ? `link: ${f.permalink}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async readFile(a: { file_id: string }): Promise<Content[]> {
    const { file: f } = await this.guardedFileInfo(a.file_id.trim());
    const author = f.user ? (await this.deps.directory.user(this.slack, f.user)).name : "unknown";
    const meta = this.fileMeta(f, author);
    const url: string | undefined = f.url_private_download ?? f.url_private;
    const mime = String(f.mimetype ?? "");
    const ft = String(f.filetype ?? "").toLowerCase();
    if (!url || f.mode === "external" || f.mode === "tombstone") return [{ type: "text", text: `${meta}\n(no downloadable content)` }];

    if (mime.startsWith("image/") && this.deps.media) {
      const bytes = await this.slack.download(url, 40 * 1024 * 1024);
      const fitted = await this.deps.media.fitImage(bytes, mime, MAX_IMAGE_B64);
      if (!fitted) return [{ type: "text", text: `${meta}\n(image format not supported for preview)` }];
      return [
        { type: "text", text: meta },
        { type: "image", data: fitted.data.toString("base64"), mimeType: fitted.mimeType },
      ];
    }
    if ((mime === "application/pdf" || ft === "pdf") && this.deps.media) {
      const bytes = await this.slack.download(url, 30 * 1024 * 1024);
      const { pages, text } = await this.deps.media.pdfText(bytes);
      return [{ type: "text", text: `${meta}\npages: ${pages}\n\n${capText(text)}` }];
    }
    if (mime.startsWith("text/") || TEXT_TYPES.has(ft) || mime === "application/json" || f.mode === "snippet") {
      const bytes = await this.slack.download(url, 5 * 1024 * 1024);
      return [{ type: "text", text: `${meta}\n\n${capText(bytes.toString("utf8"))}` }];
    }
    return [{ type: "text", text: `${meta}\n(this file type can't be read here; metadata only)` }];
  }

  async uploadFile(a: {
    channel?: string;
    filename: string;
    text_content?: string;
    base64_content?: string;
    title?: string;
    comment?: string;
    thread_ts?: string;
  }) {
    const ch = this.resolveChannel(a.channel);
    if ((a.text_content === undefined) === (a.base64_content === undefined)) {
      throw new GuardError("Give exactly one of text_content or base64_content.");
    }
    const filename = a.filename.trim().replace(/[/\\]/g, "_");
    if (!filename) throw new GuardError("filename is required.");
    const bytes =
      a.text_content !== undefined ? Buffer.from(a.text_content, "utf8") : Buffer.from(a.base64_content!.replace(/\s+/g, ""), "base64");
    if (bytes.length === 0) throw new GuardError("The file is empty.");
    if (bytes.length > MAX_UPLOAD) throw new GuardError(`The file is ${fmtSize(bytes.length)}; the limit is 10 MB.`);
    let threadTs: string | undefined;
    if (a.thread_ts) {
      const parent = await this.threadParent(ch.id, this.assertTs(a.thread_ts, "thread_ts"));
      threadTs = parent.thread_ts ?? parent.ts;
    }
    const up = await this.slack.call("files.getUploadURLExternal", { filename, length: bytes.length });
    await this.slack.uploadBytes(up.upload_url, bytes, filename);
    const comment = a.comment?.trim() ? `*${this.client.postAsName}:* ${await this.toSlackText(ch.id, a.comment)}` : undefined;
    await this.slack.call("files.completeUploadExternal", {
      files: [{ id: up.file_id, title: a.title || filename }],
      channel_id: ch.id,
      initial_comment: comment,
      thread_ts: threadTs,
    });
    await this.deps.store.recordPosted(this.client.id, ch.id, "file", up.file_id);
    return `Uploaded ${filename} (${up.file_id}, ${fmtSize(bytes.length)}) to #${ch.name}${threadTs ? " in the thread" : ""}.`;
  }

  async deleteFile(a: { file_id: string }) {
    const id = a.file_id.trim();
    if (!FILE_ID_RE.test(id)) throw new GuardError(`Invalid file id "${a.file_id}".`);
    const ch = await this.assertOwnPost("file", id);
    const gone = (e: unknown) => e instanceof SlackError && (e.code === "file_not_found" || e.code === "file_deleted");
    let file: any;
    try {
      file = (await this.slack.call("files.info", { file: id, count: 0 })).file;
    } catch (e) {
      if (!gone(e)) throw e;
      await this.deps.store.forgetPosted(this.client.id, ch.id, "file", id);
      return `File ${id} was already deleted.`;
    }
    // Right after an upload Slack may not list the share yet; ownership is already proven by
    // posted_items. Refuse only if the file is now shared somewhere but not in this channel.
    const shared = ClientService.fileChannels(file);
    if (shared.size > 0 && !shared.has(ch.id)) {
      throw new GuardError("That file is no longer in your channel, so this connector won't delete it.");
    }
    try {
      await this.slack.call("files.delete", { file: id });
    } catch (e) {
      if (!gone(e)) throw e;
    }
    await this.deps.store.forgetPosted(this.client.id, ch.id, "file", id);
    return `Deleted file ${id}.`;
  }

  // ---------- people ----------

  async listMembers(a: { channel?: string }) {
    const ch = this.resolveChannel(a.channel);
    const people = await this.deps.directory.channelMembers(this.slack, ch.id);
    people.sort((x, y) => Number(x.isBot) - Number(y.isBot) || x.name.localeCompare(y.name));
    const lines = people.map((p) => `${p.name}${p.title ? ` — ${p.title}` : ""}${p.isBot ? " [bot]" : ""}`);
    return `${this.channelHeader(ch)}${people.length} members:\n${lines.join("\n")}`;
  }
}

/** Replace "@Name" (longest names first) with <@U…> for the given people. Exported for tests. */
export function mentionize(text: string, people: Person[]): string {
  const named = people
    .filter((p) => p.name && p.id)
    .sort((x, y) => y.name.length - x.name.length);
  let out = text;
  for (const p of named) {
    const esc = p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(^|[^\\w<])@${esc}(?![\\w])`, "gi"), (_, pre: string) => `${pre}<@${p.id}>`);
  }
  return out;
}

function fmtSize(n: number | undefined): string {
  if (!n && n !== 0) return "?";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function capText(s: string): string {
  return s.length > MAX_TEXT_OUT ? `${s.slice(0, MAX_TEXT_OUT)}\n\n[truncated: showing ${MAX_TEXT_OUT} of ${s.length} characters]` : s;
}
