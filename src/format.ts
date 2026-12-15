import { fileVisibleInPost } from "./file-scope.ts";
import { buildPermalink, parsePermalink } from "./permalink.ts";
import { isoInTz } from "./time.ts";

export interface SlackMessage {
  ts: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  subtype?: string;
  text?: string;
  reply_count?: number;
  latest_reply?: string;
  files?: Array<{ id: string; name?: string; title?: string; mode?: string }>;
  attachments?: SlackAttachment[];
  blocks?: any[];
}

export interface SlackAttachment {
  fallback?: string;
  text?: string;
  pretext?: string;
  title?: string;
  /** Set on unfurled message links and forwarded/shared messages. */
  is_msg_unfurl?: boolean;
  is_share?: boolean;
  channel_id?: string;
  from_url?: string;
  original_url?: string;
  title_link?: string;
  blocks?: any[];
}

function attachmentVisible(a: SlackAttachment, allowed: ReadonlySet<string>): boolean {
  let source = a.channel_id;
  for (const url of [a.from_url, a.original_url, a.title_link]) {
    if (!url) continue;
    const u = URL.parse(url);
    if (!u || !(u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"))) continue;
    if (!/^\/(archives|client)\//.test(u.pathname)) continue;
    const link = parsePermalink(url);
    if (!link || (source && link.channelId !== source)) return false;
    source = link.channelId;
  }
  if (source) return allowed.has(source);
  return !a.is_msg_unfurl && !a.is_share;
}

/**
 * Attachments that are safe to show. A link to (or a forward of) a message from another
 * channel puts that message's text into an attachment here; it is hidden unless the source
 * channel is one of the client's own. Ordinary bot/link attachments are kept.
 */
export function visibleAttachments(m: SlackMessage, allowedChannels: ReadonlySet<string>): { shown: SlackAttachment[]; hidden: number } {
  const shown: SlackAttachment[] = [];
  let hidden = 0;
  for (const a of m.attachments ?? []) {
    if (attachmentVisible(a, allowedChannels)) shown.push(a);
    else hidden++;
  }
  return { shown, hidden };
}

export interface RenderContext {
  /** The client's channel ids; content quoted from any other channel is hidden. */
  allowedChannels: ReadonlySet<string>;
  tz: string;
  workspaceUrl: string;
  channelId: string;
  /** user id -> display name */
  userNames: Map<string, string>;
  /** user ids that are bots */
  botUsers: Set<string>;
  /** bot_id -> name, for bot messages without a username */
  botNames: Map<string, string>;
  /** The client's own Slack user: their messages are marked [client]. */
  clientUserId?: string | null;
  /** Verified Slack bot identity and the client's ledger entries for this channel. */
  connectorBotId?: string | null;
  ownedMessages?: ReadonlySet<string>;
  /** Guest accounts other than the client. */
  guestUsers?: Set<string>;
}

/** All user ids a message mentions or is authored by, so names can be fetched in one go. */
export function collectUserIds(msgs: SlackMessage[], allowedChannels: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.user && !m.bot_id) ids.add(m.user);
    const text = visibleText(m, allowedChannels);
    for (const x of text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) ids.add(x[1]!);
  }
  return ids;
}

/** Slack mrkdwn -> plain text with readable mentions. */
export function renderSlackText(text: string, userNames: Map<string, string>): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${userNames.get(id) ?? "unknown"}`)
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => `#${label || id}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, label?: string) => label ?? "@group")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!date\^\d+\^[^|>]*\|([^>]*)>/g, "$1")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/<mailto:[^|>]+\|([^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Only visit known display elements. Never traverse opaque metadata or action payloads. */
function richText(element: any, depth = 0): string {
  if (!element || depth > 12) return "";
  switch (element.type) {
    case "rich_text":
    case "rich_text_list":
    case "rich_text_preformatted":
    case "rich_text_quote":
    case "rich_text_section": {
      if (!Array.isArray(element.elements)) return "";
      const sep = element.type === "rich_text" || element.type === "rich_text_list" ? "\n" : "";
      return element.elements.map((child: unknown) => richText(child, depth + 1)).join(sep);
    }
    case "user": return /^[UW][A-Z0-9]+$/.test(element.user_id) ? `<@${element.user_id}>` : "@unknown";
    case "usergroup": return "@group";
    case "channel": return "#channel";
    case "emoji": return element.name ? `:${element.name}:` : "";
    case "link": return element.text ? `${element.text} (${element.url})` : element.url ?? "";
    case "text": return typeof element.text === "string" ? element.text : "";
    default: return "";
  }
}

function blocksText(blocks: any[] | undefined): string {
  if (!Array.isArray(blocks)) return "";
  const out: string[] = [];
  for (const b of blocks) {
    if (b?.type === "rich_text") out.push(richText(b));
    if (b?.type === "markdown" && typeof b.text === "string") out.push(b.text);
    if (b?.text?.text) out.push(String(b.text.text));
    if (Array.isArray(b?.fields)) out.push(...b.fields.map((f: any) => String(f?.text ?? "")).filter(Boolean));
    if (b?.type === "context" && Array.isArray(b.elements)) {
      out.push(...b.elements.map((e: any) => String(e?.text ?? "")).filter(Boolean));
    }
  }
  return out.join("\n");
}

/** Raw Slack text shared by reads, lookup, search, mentions and scheduled previews. */
export function visibleText(m: SlackMessage, allowed: ReadonlySet<string>, includeHiddenNote = false): string {
  const lines = [m.text?.trim() ? m.text : blocksText(m.blocks)];
  const { shown, hidden } = visibleAttachments(m, allowed);
  for (const a of shown) {
    const body = a.text?.trim() ? a.text : blocksText(a.blocks) || a.fallback;
    const quote = [a.pretext, a.title, body].filter(Boolean).join("\n");
    if (quote) lines.push(`> ${quote.replace(/\n/g, "\n> ")}`);
  }
  if (hidden && includeHiddenNote) lines.push(`[${hidden} shared message${hidden === 1 ? "" : "s"} from another channel hidden]`);
  return lines.filter(Boolean).join("\n");
}

/** Keep untrusted display names from supplying their own role tags or extra header lines. */
function authorName(name: string): string {
  return name.replace(/[\r\n\u2028\u2029]/g, " ").replaceAll("[", "(").replaceAll("]", ")");
}

export function authorOf(m: SlackMessage, ctx: RenderContext): string {
  if (m.bot_id || m.subtype === "bot_message") {
    const name = authorName(m.username || m.bot_profile?.name || (m.bot_id ? ctx.botNames.get(m.bot_id) : undefined) || "bot");
    const verified = m.bot_id && m.bot_id === ctx.connectorBotId && ctx.ownedMessages?.has(m.ts);
    return verified ? `${name} [bot, posted through this connector]` : `${name} [bot]`;
  }
  if (m.user) {
    const known = ctx.userNames.get(m.user);
    if (!known) return "User [unknown]";
    const name = authorName(known);
    if (ctx.clientUserId && m.user === ctx.clientUserId) return `${name} [client]`;
    if (ctx.botUsers.has(m.user)) return `${name} [bot]`;
    return ctx.guestUsers?.has(m.user) ? `${name} [guest]` : name;
  }
  return "User [unknown]";
}

export function formatMessage(m: SlackMessage, ctx: RenderContext, opts: { inThread?: boolean } = {}): string {
  const body = visibleText(m, ctx.allowedChannels, true);
  const text = renderSlackText(body, ctx.userNames).trim() || "(no text)";

  const meta: string[] = [];
  const isReply = Boolean(m.thread_ts && m.thread_ts !== m.ts);
  if (!opts.inThread && m.reply_count) {
    const last = m.latest_reply ? `, last ${isoInTz(m.latest_reply, ctx.tz)}` : "";
    meta.push(`${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"}${last}`);
  }
  if (isReply && !opts.inThread) meta.push(`reply in thread ${m.thread_ts}`);
  if (m.subtype === "thread_broadcast") meta.push("also sent to channel");
  const files = (m.files ?? []).filter((f) => fileVisibleInPost(f, ctx.channelId));
  if (files.length) meta.push(`files: ${files.map((f) => `${f.name || f.title || "file"} (${f.id})`).join(", ")}`);
  meta.push(`ts ${m.ts}`);

  const link = ctx.workspaceUrl ? "\n" + buildPermalink(ctx.workspaceUrl, ctx.channelId, m.ts, isReply ? m.thread_ts : null) : "";
  return `${isoInTz(m.ts, ctx.tz)} · ${authorOf(m, ctx)}\n${text}\n[${meta.join(" · ")}]${link}`;
}
