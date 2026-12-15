import { fileChannels, fileSlot, fileVisibleInPost, soleShare } from "./file-scope.ts";
import type { ClientChannel, ClientRecord, PostedKind, Store } from "./db.ts";
import {
  collectUserIds,
  formatMessage,
  renderSlackText,
  visibleText,
  type RenderContext,
  type SlackMessage,
} from "./format.ts";
import { formatOutgoing, MarkdownError } from "./markdown.ts";
import { outcomeUnknown, performWrite, SCHEDULED_ID } from "./ledger.ts";
import { buildPermalink, parsePermalink, TS_RE } from "./permalink.ts";
import type { Directory, Person } from "./people.ts";
import { scanChannel, type Scan } from "./scan.ts";
import { SlackError, type SlackApi, type ScanBudget } from "./slack.ts";
import type { ThreadCache } from "./threads.ts";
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
  /** Max messages including replies a search scans. */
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

const FILE_UNAVAILABLE = "That file is unavailable in your channel.";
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
    if (!hit) throw new GuardError(`Unknown channel. Your channels: ${chans.map((c) => c.name).join(", ")}.`);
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
    if (!TS_RE.test(t)) throw new GuardError(`Invalid ${what}. It looks like 1734260000.123456.`);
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

  /** files.info, but only for files shared to one of this client's channels. */
  async guardedFileInfo(fileId: string): Promise<{ file: any; channel: ClientChannel }> {
    if (!FILE_ID_RE.test(fileId)) throw new GuardError(`Invalid file id. It looks like F0123ABCD.`);
    let file: any;
    try {
      file = (await this.slack.call("files.info", { file: fileId, count: 0 })).file;
    } catch (e) {
      if (e instanceof SlackError && ["file_not_found", "file_deleted", "access_denied", "not_allowed"].includes(e.code)) throw new GuardError(FILE_UNAVAILABLE);
      throw e;
    }
    const shared = fileChannels(file);
    const channel = this.client.channels.find((c) => shared.has(c.id));
    if (!channel || file?.id !== fileId || file.mode === "tombstone") throw new GuardError(FILE_UNAVAILABLE);
    return { file, channel };
  }

  /**
   * Only items this client posted through the connector can be edited or deleted.
   * A message ts is unique only within one channel, so for multi-channel clients the
   * channel name settles any ambiguity.
   */
  async assertOwnPost(kind: PostedKind, slackId: string, channelName?: string): Promise<ClientChannel> {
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
      const what = {
        message: "edit or delete messages posted",
        file: "delete files uploaded",
        reaction: "remove reactions added",
        scheduled: "change scheduled messages created",
      }[kind];
      throw new GuardError(`You can only ${what} through this connector as '${this.client.postAsName}'.`);
    }
    return this.assertChannelId(channelId);
  }

  // ---------- rendering ----------

  private async renderCtx(channelId: string, msgs: SlackMessage[], deadline?: number): Promise<RenderContext> {
    const allowedChannels = this.allowedChannels;
    const ids = collectUserIds(msgs, allowedChannels);
    // The bot can see more people than the guest. Never enrich an unverified reference.
    const members = ids.size
      ? await this.deps.directory.channelMemberIds(this.slack, channelId, deadline).catch(() => new Set<string>())
      : new Set<string>();
    const profiles = await this.deps.directory.many(this.slack, [...ids].filter((id) => members.has(id)), deadline);
    const people = [...profiles].filter(([, p]) => !p.deleted && !p.unknown);
    const botNames = new Map<string, string>();
    for (const m of msgs) {
      if (m.bot_id && !m.username && !m.bot_profile?.name && !botNames.has(m.bot_id)) {
        botNames.set(m.bot_id, await this.deps.directory.botName(this.slack, m.bot_id, deadline));
      }
    }
    // Omit optional links and identity labels on lookup failure, including a spent scan budget.
    const workspaceUrl = msgs.length ? await this.slack.getWorkspaceUrl().catch(() => "") : "";
    const connectorBotId = workspaceUrl && msgs.some((m) => m.bot_id)
      ? await this.slack.getBotId().catch(() => null) : null;
    const candidates = connectorBotId ? msgs.filter((m) => m.bot_id === connectorBotId).map((m) => m.ts) : [];
    const ownedMessages = candidates.length
      ? await this.deps.store.ownedMessageIds(this.client.id, channelId, candidates).catch(() => []) : [];
    return {
      allowedChannels,
      tz: this.client.timezone,
      workspaceUrl,
      channelId,
      userNames: new Map(people.map(([id, p]) => [id, p.name])),
      botUsers: new Set(people.filter(([, p]) => p.isBot).map(([id]) => id)),
      botNames,
      clientUserId: this.client.clientUserId,
      connectorBotId,
      ownedMessages: new Set(ownedMessages),
      guestUsers: new Set(people.filter(([, p]) => p.isGuest && !p.isBot).map(([id]) => id)),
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

  private async findMessage(ch: ClientChannel, ts: string, threadTs?: string | null): Promise<SlackMessage | undefined> {
    const deadline = Date.now() + 15_000;
    const range = { channel: ch.id, oldest: ts, latest: ts, inclusive: true };
    if (!threadTs || threadTs === ts) {
      const r = await this.slack.call("conversations.history", { ...range, limit: 1 }, { deadline });
      const hit = (r.messages as SlackMessage[]).find((m) => m.ts === ts);
      if (hit) return hit;
    }
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 10; page++) {
        const r = await this.slack.call("conversations.replies", {
          ...range, ts: threadTs ?? ts, limit: 100, cursor,
        }, { deadline });
        const hit = (r.messages as SlackMessage[]).find((m) => m.ts === ts);
        if (hit) return hit;
        cursor = r.response_metadata?.next_cursor || undefined;
        if (!cursor && !r.has_more) return undefined;
        if (!cursor) break;
      }
    } catch (e) {
      if (e instanceof SlackError && ["thread_not_found", "message_not_found"].includes(e.code)) return undefined;
      throw e;
    }
    throw new GuardError("The thread lookup was incomplete. Use read_thread with its continuation cursor.");
  }

  async getMessage(a: { permalink: string }) {
    const p = parsePermalink(a.permalink);
    if (!p) throw new GuardError("That doesn't look like a Slack message link.");
    const ch = this.assertChannelId(p.channelId);
    const msg = await this.findMessage(ch, p.ts, p.threadTs);
    if (!msg) throw new GuardError("No message at that link in your channel (it may have been deleted).");
    return this.channelHeader(ch) + (await this.render(ch.id, [msg]));
  }

  private async withScan(work: (budget: ScanBudget) => Promise<string>): Promise<string> {
    return this.slack.withBudget(this.limits.searchBudgetMs, this.limits.searchMaxCalls, async (budget) => {
      const result = await work(budget);
      return (budget.cut || Date.now() >= budget.deadline) && !result.split("\n\n", 1)[0]!.includes("\nCUT OFF:")
        ? "CUT OFF: The scan or name lookups reached a time, call or rate limit. Results may be incomplete.\n" + result
        : result;
    });
  }

  private scanChannel(ch: ClientChannel, budget: ScanBudget, oldest: number, parentsOldest = oldest, replies = true) {
    return scanChannel(this.slack, this.deps.threads, ch.id, budget, this.limits.searchMaxMessages, oldest, parentsOldest, replies);
  }

  private scanSummary(scan: Scan, oldest: number): string {
    return (
      `Checked ${scan.top.length} top-level messages and finished ${scan.scanned} of ${scan.threads} threads. Results since ` +
      `${isoInTz(oldest, this.client.timezone).slice(0, 10)} (${scan.fromCache} threads from cache` +
      `${scan.skipped ? `, ${scan.skipped} deleted during the scan` : ""}).`
    );
  }

  private static cutNote(scan: Scan): string {
    return scan.cutReasons.length
      ? `\nCUT OFF: ${scan.cutReasons.join("; ")}. Results may be incomplete; narrow 'since' or search again (finished threads are cached).`
      : "";
  }

  async searchMessages(a: { channel?: string; query: string; since?: string; from?: string }) {
    return this.withScan(async (budget) => {
      const ch = this.resolveChannel(a.channel);
      const tz = this.client.timezone;
      const words = a.query.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0) throw new GuardError("Give at least one search word.");
      const fromQ = a.from?.trim().replace(/^@/, "").toLowerCase() || null;
      const oldest = parseTimeInput(a.since || "90d", tz);
      const scan = await this.scanChannel(ch, budget, oldest);
      const { all } = scan;

      const allowed = this.allowedChannels;
      const rawText = (m: SlackMessage) =>
        [visibleText(m, allowed), ...(m.files ?? []).filter((f) => fileVisibleInPost(f, ch.id)).map((f) => `${f.name ?? ""} ${f.title ?? ""}`)].join(" ");
      const matches = (input: string, names: Map<string, string>) => {
        const text = renderSlackText(input, names).toLowerCase();
        return words.every((w) => text.includes(w));
      };
      const noNames = new Map<string, string>();
      const candidates = all.filter((m) => {
        const text = rawText(m);
        return /<@[UW]/.test(text) || matches(text, noNames);
      });
      // Names only for candidates, within the same request budget.
      const ctx = await this.renderCtx(ch.id, candidates, budget.deadline);
      const hits = candidates.filter((m) => {
        const author = (m.username || m.bot_profile?.name || (m.user ? ctx.userNames.get(m.user) : "") || "").toLowerCase();
        if (fromQ && !author.includes(fromQ)) return false;
        return matches(rawText(m), ctx.userNames);
      });
      hits.sort((x, y) => Number(y.ts) - Number(x.ts));
      const shown = hits.slice(0, 40);

      const summary =
        `${this.scanSummary(scan, oldest)} ` +
        `${hits.length} match${hits.length === 1 ? "" : "es"}${hits.length > shown.length ? `, showing the newest ${shown.length}` : ""}.` +
        ClientService.cutNote(scan);
      const body = shown.map((m) => formatMessage(m, ctx, {})).join("\n\n");
      return `${this.channelHeader(ch)}${summary}${body ? `\n\n${body}` : ""}`;
    });
  }

  /** Slack applies the limit to the transformed payload, including any attribution. */
  checkedMarkdown(text: string): string {
    const excess = text.length - 12_000;
    if (excess > 0) {
      throw new GuardError(`The formatted text exceeds Slack's 12,000-character limit. Shorten it by at least ${excess} character${excess === 1 ? "" : "s"}.`);
    }
    return text;
  }

  async toMarkdown(channelId: string, text: string): Promise<string> {
    const members = text.includes("@") ? await this.deps.directory.channelMembers(this.slack, channelId) : [];
    return this.checkedMarkdown(mentionize(text, members));
  }

  /** Escape Slack control characters and turn "@Name" for channel members into real mentions (mrkdwn text). */
  async toSlackText(channelId: string, text: string): Promise<string> {
    const members = text.includes("@") ? await this.deps.directory.channelMembers(this.slack, channelId) : [];
    return mentionize(text, members, true);
  }

  async sendMessage(a: { channel?: string; text: string; thread_ts?: string; also_send_to_channel?: boolean }) {
    const ch = this.resolveChannel(a.channel);
    if (!a.text.trim()) throw new GuardError("The message text is empty.");
    let threadTs: string | undefined;
    if (a.thread_ts) {
      const parent = await this.threadParent(ch.id, this.assertTs(a.thread_ts, "thread_ts"));
      threadTs = parent.thread_ts ?? parent.ts;
    }
    const request = {
      channel: ch.id,
      markdown_text: await this.toMarkdown(ch.id, a.text),
      thread_ts: threadTs,
      reply_broadcast: threadTs && a.also_send_to_channel ? true : undefined,
      username: this.client.postAsName,
      icon_url: this.client.postAsIconUrl ?? undefined,
    };
    const { receipt: ts, warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "message", action: "create", target: null, request,
    }, async () => (await this.slack.call("chat.postMessage", request)).ts);
    const posted = `Posted as '${this.client.postAsName}'${threadTs ? " in the thread" : ""}. ts ${ts}${warning}`;
    try {
      return posted + "\n" + buildPermalink(await this.slack.getWorkspaceUrl(), ch.id, ts, threadTs);
    } catch {
      return posted + "\nPermalink unavailable. Do not resend.";
    }
  }

  async editMessage(a: { ts: string; text: string; channel?: string }) {
    const ts = this.assertTs(a.ts);
    const ch = await this.assertOwnPost("message", ts, a.channel);
    if (!a.text.trim()) throw new GuardError("The new text is empty. Use delete_message to remove a message.");
    const markdown = await this.toMarkdown(ch.id, a.text);
    try {
      await this.slack.call("chat.update", { channel: ch.id, ts, markdown_text: markdown });
    } catch (e) {
      if (!outcomeUnknown(e)) throw e;
      throw new GuardError(`Slack may have edited message ${ts}. Check it before another edit.`);
    } finally {
      this.deps.threads.deleteChannel(ch.id);
    }
    return `Edited message ${ts}.`;
  }

  async deleteMessage(a: { ts: string; channel?: string }) {
    const ts = this.assertTs(a.ts);
    const ch = await this.assertOwnPost("message", ts, a.channel);
    const { warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "message", action: "remove", target: ts,
    }, async () => {
      try {
        await this.slack.call("chat.delete", { channel: ch.id, ts });
      } catch (e) {
        if (!(e instanceof SlackError && e.code === "message_not_found")) throw e;
      } finally {
        this.deps.threads.deleteChannel(ch.id);
      }
      return ts;
    });
    return `Deleted message ${ts}.${warning}`;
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
      files.push(...(r.files ?? []).filter((f: any) => fileChannels(f).has(ch.id) && f.mode !== "tombstone"));
      if (!r.paging || page >= r.paging.pages) break;
    }
    if (files.length === 0) return "No files found.";
    files.sort((x, y) => Number(y.created) - Number(x.created));
    const members = await this.deps.directory.channelMemberIds(this.slack, ch.id);
    const people = await this.deps.directory.many(this.slack, files.map((f) => f.user).filter((id) => members.has(id)));
    const lines = files.map((f) => {
      const who = people.get(f.user)?.deleted ? "unknown" : people.get(f.user)?.name ?? "unknown";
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
    return fileSlot(() => this.readFileContent(a.file_id.trim()), new GuardError("A file is being processed. Try again shortly."));
  }

  private async readFileContent(fileId: string): Promise<Content[]> {
    const { file: f, channel } = await this.guardedFileInfo(fileId);
    const person = f.user && (await this.deps.directory.channelMemberIds(this.slack, channel.id)).has(f.user)
      ? await this.deps.directory.user(this.slack, f.user) : null;
    const author = person && !person.deleted ? person.name : "unknown";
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
      return [{ type: "text", text: `${meta}\npages: ${pages}\n\n${text}` }];
    }
    if (mime.startsWith("text/") || TEXT_TYPES.has(ft) || mime === "application/json" || f.mode === "snippet") {
      const bytes = await this.slack.download(url, 5 * 1024 * 1024);
      return [{ type: "text", text: `${meta}\n\n${bytes.toString("utf8")}` }];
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
    const comment = a.comment?.trim()
      ? this.checkedMarkdown(`*${this.client.postAsName}:* ${await this.toSlackText(ch.id, a.comment)}`)
      : undefined;
    const title = a.title || filename;
    const { receipt, warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "file", action: "create", target: null,
      request: { filename, title, comment, threadTs }, bytes,
      stageFile: async () => {
        const up = await this.slack.call("files.getUploadURLExternal", { filename, length: bytes.length });
        await this.slack.uploadBytes(up.upload_url, bytes, filename);
        return up.file_id;
      },
    }, async (fileId) => {
      await this.slack.call("files.completeUploadExternal", {
        files: [{ id: fileId, title }], channel_id: ch.id, initial_comment: comment, thread_ts: threadTs,
      });
      return fileId!;
    });
    return `Uploaded ${filename} (${receipt}, ${fmtSize(bytes.length)}) to #${ch.name}${threadTs ? " in the thread" : ""}.${warning}`;
  }

  async deleteFile(a: { file_id: string }) {
    const id = a.file_id.trim();
    if (!FILE_ID_RE.test(id)) throw new GuardError("Invalid file id.");
    const ch = await this.assertOwnPost("file", id);
    let file: any;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        file = (await this.slack.call("files.info", { file: id, count: 0 })).file;
        if (fileChannels(file).size || attempt === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    } catch (e) {
      if (e instanceof SlackError && e.code === "file_deleted") {
        await this.deps.store.forgetPosted(this.client.id, ch.id, "file", id);
        return "The file was already deleted.";
      }
      if (e instanceof SlackError && e.code === "file_not_found") throw new GuardError(FILE_UNAVAILABLE);
      throw e;
    }
    const share = file?.id === id && soleShare(file, ch.id);
    if (!share) throw new GuardError("Cannot verify a single file share in your channel. Nothing was removed.");

    // A reshare can race files.info. Target the specific bot message, never the workspace file.
    const message = await this.findMessage(ch, share.ts, share.threadTs);
    const botId = await this.slack.getBotId();
    const botUser = await this.slack.getBotUserId();
    const authored = message && (message.bot_id ? message.bot_id === botId : botUser && message.user === botUser);
    if (!message || !authored || message.files?.length !== 1 || message.files[0]?.id !== id ||
        !fileVisibleInPost(message.files[0], ch.id) || (file.user && file.user !== botUser)) {
      throw new GuardError("Cannot verify the connector's original file post. Nothing was removed.");
    }
    const { warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "file", action: "remove", target: id,
    }, async () => {
      try {
        await this.slack.call("chat.delete", { channel: ch.id, ts: share.ts });
      } finally {
        this.deps.threads.deleteChannel(ch.id);
      }
      return id;
    });
    return "Removed the file post from this channel. The file may still exist in Slack." + warning;
  }

  // ---------- people ----------

  async listMembers(a: { channel?: string }) {
    const ch = this.resolveChannel(a.channel);
    const people = await this.deps.directory.channelMembers(this.slack, ch.id);
    people.sort((x, y) => x.name.localeCompare(y.name));
    const line = (p: Person) => `${p.name}${p.title ? ` — ${p.title}` : ""}`;
    const uid = this.client.clientUserId;
    const client = people.filter((p) => p.id === uid && !p.unknown);
    const unknown = people.filter((p) => p.unknown);
    const others = people.filter((p) => p.id !== uid && !p.unknown);
    const bots = others.filter((p) => p.isBot);
    const guests = others.filter((p) => !p.isBot && p.isGuest);
    const team = others.filter((p) => !p.isBot && !p.isGuest);
    const sections = [
      client.length ? `Client (the person you're assisting): ${client.map(line).join(", ")}` : `Client: ${this.client.name}`,
      `Team (${team.length}):\n${team.map(line).join("\n") || "(none)"}`,
      guests.length ? `Other guests (${guests.length}):\n${guests.map(line).join("\n")}` : "",
      `Bots and apps (${bots.length}):\n${bots.map(line).join("\n") || "(none)"}`,
      unknown.length ? `Unknown role (${unknown.length}) — Slack profile unavailable.` : "",
    ].filter(Boolean);
    return `${this.channelHeader(ch)}${people.length} members.\n\n${sections.join("\n\n")}`;
  }

  // ---------- activity ----------

  /** Newest activity first: new top-level posts and threads with new replies (even if started long ago). */
  async recentActivity(a: { channel?: string; since?: string }) {
    return this.withScan(async (budget) => {
      const ch = this.resolveChannel(a.channel);
      const tz = this.client.timezone;
      const since = parseTimeInput(a.since || "24h", tz);
      const parentsOldest = Math.min(since, Math.floor(Date.now() / 1000) - 90 * 86400);
      const { top, cutReasons } = await this.scanChannel(ch, budget, since, parentsOldest, false);
      const cut = cutReasons.length > 0;
      const lastActivity = (m: SlackMessage) => Math.max(Number(m.ts), Number(m.latest_reply ?? 0));
      const active = top.filter((m) => lastActivity(m) >= since).sort((x, y) => lastActivity(y) - lastActivity(x));
      const shown = active.slice(0, 50);
      const head =
        `${active.length} conversation${active.length === 1 ? "" : "s"} active since ${isoInTz(since, tz)} ` +
        `(new posts, and threads started in the last 90 days that got new replies; newest activity first` +
        `${active.length > shown.length ? `; showing ${shown.length}` : ""}). Use read_thread to see the replies.` +
        (cut ? "\nCUT OFF: stopped reading history early (time, call or rate limit); threads started longer ago may be missing." : "");
      const ctx = await this.renderCtx(ch.id, shown, budget.deadline);
      return `${this.channelHeader(ch)}${head}${shown.length ? "\n\n" + shown.map((m) => formatMessage(m, ctx)).join("\n\n") : ""}`;
    });
  }

  /** Messages and thread replies that @-mention the client. */
  async myMentions(a: { channel?: string; since?: string }) {
    return this.withScan(async (budget) => {
      const uid = this.client.clientUserId;
      if (!uid) throw new GuardError("This connector doesn't know your Slack user, so it can't find your mentions.");
      const ch = this.resolveChannel(a.channel);
      const oldest = parseTimeInput(a.since || "7d", this.client.timezone);
      const scan = await this.scanChannel(ch, budget, oldest, Math.min(oldest, Math.floor(Date.now() / 1000) - 90 * 86400));
      const hits = scan.all
        .filter((m) => {
          const text = visibleText(m, this.allowedChannels);
          return text.includes(`<@${uid}>`) || text.includes(`<@${uid}|`);
        })
        .sort((x, y) => Number(y.ts) - Number(x.ts));
      const shown = hits.slice(0, 40);
      const ctx = await this.renderCtx(ch.id, shown, budget.deadline);
      const head =
        `${hits.length} mention${hits.length === 1 ? "" : "s"} of ${this.client.name} since ${isoInTz(oldest, this.client.timezone)}` +
        `${hits.length > shown.length ? `, showing the newest ${shown.length}` : ""}. ${this.scanSummary(scan, oldest)}` +
        ClientService.cutNote(scan);
      return `${this.channelHeader(ch)}${head}${shown.length ? "\n\n" + shown.map((m) => formatMessage(m, ctx)).join("\n\n") : ""}`;
    });
  }

  // ---------- pins & bookmarks ----------

  async listPins(a: { channel?: string }) {
    const ch = this.resolveChannel(a.channel);
    const r = await this.slack.call("pins.list", { channel: ch.id });
    const items = ((r.items ?? []) as any[]).filter((i) => i.channel === ch.id && (!i.message?.channel || i.message.channel === ch.id));
    const msgs = items.filter((i) => i.type === "message" && i.message).map((i) => i.message as SlackMessage);
    const files = items.filter((i) => i.type === "file" && fileVisibleInPost(i.file, ch.id)).map((i) => i.file);
    if (!msgs.length && !files.length) return `${this.channelHeader(ch)}Nothing is pinned.`;
    const parts: string[] = [`${msgs.length + files.length} pinned item${msgs.length + files.length === 1 ? "" : "s"}:`];
    if (msgs.length) parts.push(await this.render(ch.id, msgs));
    for (const f of files) parts.push(`file: ${f.name ?? f.title} (${f.id})${f.permalink ? `\n${f.permalink}` : ""}`);
    return this.channelHeader(ch) + parts.join("\n\n");
  }

  async listBookmarks(a: { channel?: string }) {
    const ch = this.resolveChannel(a.channel);
    const r = await this.slack.call("bookmarks.list", { channel_id: ch.id });
    const marks = ((r.bookmarks ?? []) as any[]).filter((b) => b.channel_id === ch.id);
    if (!marks.length) return `${this.channelHeader(ch)}No bookmarks.`;
    const lines = marks.map((b) => `${b.emoji ? `${b.emoji} ` : ""}${b.title ?? "(untitled)"}${b.link ? ` — ${b.link}` : ""}`);
    return `${this.channelHeader(ch)}${marks.length} bookmark${marks.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
  }

  // ---------- reactions ----------

  /** The channel and ts of a message given by permalink, or by ts in the client's channel. */
  private async targetMessage(a: { channel?: string; ts?: string; permalink?: string }): Promise<{ ch: ClientChannel; ts: string }> {
    let ch: ClientChannel;
    let ts: string;
    let threadTs: string | null = null;
    if (a.permalink) {
      const p = parsePermalink(a.permalink);
      if (!p) throw new GuardError("That doesn't look like a Slack message link.");
      ch = this.assertChannelId(p.channelId);
      ts = p.ts;
      threadTs = p.threadTs;
    } else if (a.ts) {
      ch = this.resolveChannel(a.channel);
      ts = this.assertTs(a.ts);
    } else {
      throw new GuardError("Give ts or permalink.");
    }
    if (!(await this.findMessage(ch, ts, threadTs))) throw new GuardError("No message with that ts in your channel.");
    return { ch, ts };
  }

  async addReaction(a: { channel?: string; ts?: string; permalink?: string; emoji: string }) {
    const name = await this.deps.store.canonicalEmoji(emojiName(a.emoji));
    const { ch, ts } = await this.targetMessage(a);
    const id = `${ts}:${name}`;
    try {
      const { warning } = await performWrite(this.deps.store, {
        clientId: this.client.id, channelId: ch.id, kind: "reaction", action: "create", target: id,
      }, async () => {
        await this.slack.call("reactions.add", { channel: ch.id, timestamp: ts, name });
        return id;
      });
      return `Reacted :${name}: to ${ts}.${warning}`;
    } catch (e) {
      if (!(e instanceof SlackError && e.code === "already_reacted")) throw e;
      // The app's reaction is already there. Only treat it as ours if we recorded it ourselves;
      // never take over a reaction the app added for someone else.
      const ours = (await this.deps.store.findPosted(this.client.id, "reaction", id)).includes(ch.id);
      return ours
        ? `Already reacted :${name}: to ${ts}.`
        : `:${name}: is already on that message from the connector app (not added by you, so it can't be removed here).`;
    }
  }

  async removeReaction(a: { channel?: string; ts?: string; permalink?: string; emoji: string }) {
    const name = await this.deps.store.canonicalEmoji(emojiName(a.emoji));
    let ts: string;
    let channelName = a.channel;
    if (a.permalink) {
      const p = parsePermalink(a.permalink);
      if (!p) throw new GuardError("That doesn't look like a Slack message link.");
      channelName = this.assertChannelId(p.channelId).name;
      ts = p.ts;
    } else if (a.ts) {
      ts = this.assertTs(a.ts);
    } else {
      throw new GuardError("Give ts or permalink.");
    }
    const id = `${ts}:${name}`;
    const ch = await this.assertOwnPost("reaction", id, channelName);
    const { warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "reaction", action: "remove", target: id,
    }, async () => {
      try {
        await this.slack.call("reactions.remove", { channel: ch.id, timestamp: ts, name });
      } catch (e) {
        if (!(e instanceof SlackError && (e.code === "no_reaction" || e.code === "message_not_found"))) throw e;
      }
      return id;
    });
    return `Removed :${name}: from ${ts}.${warning}`;
  }

  // ---------- scheduled messages ----------

  async scheduleMessage(a: { channel?: string; text: string; post_at: string; thread_ts?: string; also_send_to_channel?: boolean }) {
    const ch = this.resolveChannel(a.channel);
    if (!a.text.trim()) throw new GuardError("The message text is empty.");
    const postAt = parseTimeInput(a.post_at, this.client.timezone);
    const now = Math.floor(Date.now() / 1000);
    if (postAt < now + 120) throw new GuardError("post_at must be at least 2 minutes in the future.");
    if (postAt > now + 120 * 86400) throw new GuardError("Slack can only schedule up to 120 days ahead.");
    let threadTs: string | undefined;
    if (a.thread_ts) {
      const parent = await this.threadParent(ch.id, this.assertTs(a.thread_ts, "thread_ts"));
      threadTs = parent.thread_ts ?? parent.ts;
    }
    // Slack doesn't apply a custom name to scheduled messages, so say who it's from in the text.
    const text = this.checkedMarkdown(`**${this.client.postAsName}:** ${await this.toMarkdown(ch.id, a.text)}`);
    const request = {
      channel: ch.id,
      markdown_text: text,
      post_at: postAt,
      thread_ts: threadTs,
      reply_broadcast: threadTs && a.also_send_to_channel ? true : undefined,
    };
    const when = isoInTz(postAt, this.client.timezone);
    const { receipt, warning } = await performWrite(this.deps.store, {
      clientId: this.client.id, channelId: ch.id, kind: "scheduled", action: "create", target: "@" + postAt, request,
    }, async () => {
      const r = await this.slack.call("chat.scheduleMessage", request);
      return `${r.scheduled_message_id}@${r.post_at ?? postAt}`;
    });
    return (
      `Scheduled for ${when}${threadTs ? " in the thread" : ""} ` +
      `(id ${parseScheduledRecord(receipt).id}). It will post under the app's name, starting "${this.client.postAsName}:". ` +
      `Cancel with delete_scheduled_message more than 60 seconds before delivery. Once posted it can't be edited here.${warning}`
    );
  }

  async listScheduledMessages(a: { channel?: string }) {
    const ch = this.resolveChannel(a.channel);
    const records = (await this.deps.store.listPosted(this.client.id, ch.id, "scheduled")).map(parseScheduledRecord);
    const mine = new Set(records.map((x) => x.id));
    if (mine.size === 0) return `${this.channelHeader(ch)}No scheduled messages.`;
    const pending: any[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.slack.call("chat.scheduledMessages.list", { channel: ch.id, limit: 100, cursor });
      pending.push(...((r.scheduled_messages ?? []) as any[]).filter((m) => m.channel_id === ch.id && mine.has(m.id)));
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    // Drop records only once their send time is well past and Slack no longer lists them as pending
    // (a fresh one may not be listed yet, and we must not lose the ability to cancel it).
    const live = new Set(pending.map((m) => m.id));
    const now = Math.floor(Date.now() / 1000);
    const unconfirmed: string[] = [];
    for (const rec of records) {
      if (live.has(rec.id)) continue;
      if (rec.postAt !== null && rec.postAt < now - 300) {
        await this.deps.store.forgetPosted(this.client.id, ch.id, "scheduled", rec.raw);
      } else unconfirmed.push(rec.id);
    }
    const note = unconfirmed.length
      ? `Slack has not confirmed the current status of ${unconfirmed.join(", ")}. Delivery may still occur.`
      : "";
    if (!pending.length) return this.channelHeader(ch) + (note || "No scheduled messages.");
    pending.sort((x, y) => x.post_at - y.post_at);
    const names = new Map<string, string>();
    const lines = pending.map((m) => `${isoInTz(m.post_at, this.client.timezone)} · id ${m.id}\n${renderSlackText(visibleText(m, this.allowedChannels), names)}`);
    return `${this.channelHeader(ch)}${pending.length} scheduled:\n\n${lines.join("\n\n")}${note ? "\n\n" + note : ""}`;
  }

  async deleteScheduledMessage(a: { channel?: string; scheduled_message_id: string }) {
    const id = a.scheduled_message_id.trim();
    if (!SCHEDULED_ID.test(id)) throw new GuardError("Invalid scheduled message ID.");
    const candidates = a.channel ? [this.resolveChannel(a.channel)] : this.client.channels;
    let found: { ch: ClientChannel; raw: string } | null = null;
    for (const c of candidates) {
      const rec = (await this.deps.store.listPosted(this.client.id, c.id, "scheduled")).map(parseScheduledRecord).find((x) => x.id === id);
      if (rec) {
        found = { ch: c, raw: rec.raw };
        break;
      }
    }
    if (!found) {
      throw new GuardError(`You can only change scheduled messages created through this connector as '${this.client.postAsName}'.`);
    }
    const { ch, raw } = found;
    try {
      const { warning } = await performWrite(this.deps.store, {
        clientId: this.client.id, channelId: ch.id, kind: "scheduled", action: "remove", target: raw,
      }, async () => {
        await this.slack.call("chat.deleteScheduledMessage", { channel: ch.id, scheduled_message_id: id });
        return raw;
      });
      return `Cancelled scheduled message ${id}.${warning}`;
    } catch (e) {
      if (!(e instanceof SlackError && e.code === "invalid_scheduled_message_id")) throw e;
      throw new GuardError(
        `Cancellation failed for ${id}. It may still be delivered or may have already been sent. Slack cannot cancel a message in the final 60 seconds.`,
      );
    }
  }
}

export { defuseSlackControls } from "./markdown.ts";

/** posted_items stores scheduled messages as "<scheduled_message_id>@<post_at>". */
function parseScheduledRecord(raw: string): { raw: string; id: string; postAt: number | null } {
  const [id, at] = raw.split("@");
  return { raw, id: id!, postAt: at && /^\d+$/.test(at) ? Number(at) : null };
}

/** ":white_check_mark:" or "white_check_mark" -> "white_check_mark" */
export function emojiName(input: string): string {
  const name = input.trim().replace(/^:|:$/g, "").toLowerCase();
  if (!/^[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/.test(name)) {
    throw new GuardError("Invalid emoji name. Use a name like white_check_mark or eyes.");
  }
  return name;
}

/** Resolve member names only in prose, preserving literal Markdown. */
export function mentionize(text: string, people: Person[], comment = false): string {
  try {
    return formatOutgoing(text, people, comment);
  } catch (e) {
    if (e instanceof MarkdownError) throw new GuardError(e.message);
    throw e;
  }
}

function fmtSize(n: number | undefined): string {
  if (!n && n !== 0) return "?";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
