import { buildPermalink } from "./permalink.ts";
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
    const quotesMessage = a.is_msg_unfurl || a.is_share || Boolean(a.channel_id);
    if (quotesMessage && !(a.channel_id && allowedChannels.has(a.channel_id))) hidden++;
    else shown.push(a);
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
  /** The name this connector posts under: those posts are marked as coming from this connector. */
  connectorName?: string;
  /** Guest accounts other than the client. */
  guestUsers?: Set<string>;
}

/** All user ids a message mentions or is authored by, so names can be fetched in one go. */
export function collectUserIds(msgs: SlackMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.user) ids.add(m.user);
    for (const t of [m.text ?? ""]) {
      for (const x of t.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) ids.add(x[1]!);
    }
  }
  return ids;
}

/** Slack mrkdwn -> plain text with readable mentions. */
export function renderSlackText(text: string, userNames: Map<string, string>): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => `@${userNames.get(id) ?? label ?? id}`)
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

function blocksText(blocks: any[] | undefined): string {
  if (!Array.isArray(blocks)) return "";
  const out: string[] = [];
  for (const b of blocks) {
    if (b?.text?.text) out.push(String(b.text.text));
    if (Array.isArray(b?.fields)) out.push(...b.fields.map((f: any) => String(f?.text ?? "")).filter(Boolean));
    if (b?.type === "context" && Array.isArray(b.elements)) {
      out.push(...b.elements.map((e: any) => String(e?.text ?? "")).filter(Boolean));
    }
  }
  return out.join("\n");
}

export function authorOf(m: SlackMessage, ctx: RenderContext): string {
  if (m.bot_id || m.subtype === "bot_message") {
    const name = m.username || m.bot_profile?.name || (m.bot_id ? ctx.botNames.get(m.bot_id) : undefined) || "bot";
    return ctx.connectorName && m.username === ctx.connectorName ? `${name} [bot, posted through this connector]` : `${name} [bot]`;
  }
  if (m.user) {
    const name = ctx.userNames.get(m.user) ?? m.user;
    if (ctx.clientUserId && m.user === ctx.clientUserId) return `${name} [client]`;
    if (ctx.botUsers.has(m.user)) return `${name} [bot]`;
    return ctx.guestUsers?.has(m.user) ? `${name} [guest]` : name;
  }
  return "unknown";
}

export function formatMessage(m: SlackMessage, ctx: RenderContext, opts: { inThread?: boolean } = {}): string {
  let body = m.text ?? "";
  if (!body.trim()) body = blocksText(m.blocks);
  const { shown: atts, hidden } = visibleAttachments(m, ctx.allowedChannels);
  const att = atts.map((a) => [a.pretext, a.title, a.text || a.fallback].filter(Boolean).join("\n")).filter(Boolean);
  if (att.length) body = [body, ...att.map((a) => `> ${a.replace(/\n/g, "\n> ")}`)].filter(Boolean).join("\n");
  if (hidden) body = [body, `[${hidden} shared message${hidden === 1 ? "" : "s"} from another channel hidden]`].filter(Boolean).join("\n");
  const text = renderSlackText(body, ctx.userNames).trim() || "(no text)";

  const meta: string[] = [];
  const isReply = Boolean(m.thread_ts && m.thread_ts !== m.ts);
  if (!opts.inThread && m.reply_count) {
    const last = m.latest_reply ? `, last ${isoInTz(m.latest_reply, ctx.tz)}` : "";
    meta.push(`${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"}${last}`);
  }
  if (isReply && !opts.inThread) meta.push(`reply in thread ${m.thread_ts}`);
  if (m.subtype === "thread_broadcast") meta.push("also sent to channel");
  const files = (m.files ?? []).filter((f) => f.mode !== "tombstone");
  if (files.length) meta.push(`files: ${files.map((f) => `${f.name || f.title || "file"} (${f.id})`).join(", ")}`);
  meta.push(`ts ${m.ts}`);

  const link = buildPermalink(ctx.workspaceUrl, ctx.channelId, m.ts, isReply ? m.thread_ts : null);
  return `${isoInTz(m.ts, ctx.tz)} · ${authorOf(m, ctx)}\n${text}\n[${meta.join(" · ")}]\n${link}`;
}
