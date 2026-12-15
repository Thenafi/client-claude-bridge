import type { ClientRecord } from "./db.ts";
import { SlackError, type SlackApi } from "./slack.ts";

/**
 * The only person data this server ever returns. Built field by field from Slack's
 * profile so emails, phone numbers and other profile fields never leave this module.
 */
export interface Person {
  id: string;
  name: string;
  title: string;
  isBot: boolean;
  /** Slack guest account (single- or multi-channel guest), e.g. the client. */
  isGuest: boolean;
  deleted: boolean;
  unknown?: boolean;
}

export function personFromSlackUser(u: any): Person {
  const p = u?.profile ?? {};
  const name =
    (p.display_name && String(p.display_name).trim()) ||
    (p.real_name && String(p.real_name).trim()) ||
    (u?.real_name && String(u.real_name).trim()) ||
    String(u?.name ?? u?.id ?? "unknown");
  return {
    id: String(u?.id ?? ""),
    name,
    title: p.title ? String(p.title) : "",
    isBot: Boolean(u?.is_bot) || u?.id === "USLACKBOT",
    isGuest: Boolean(u?.is_restricted || u?.is_ultra_restricted),
    deleted: Boolean(u?.deleted),
  };
}

const TTL_MS = 6 * 60 * 60 * 1000;
const ACCESS_TTL_MS = 30_000;
const MAX_MEMBERS = 5_000;

function remember<T>(cache: Map<string, T>, id: string, value: T, max: number) {
  cache.delete(id);
  cache.set(id, value);
  if (cache.size > max) cache.delete(cache.keys().next().value!);
}

/** Process-wide cache of names. Shared across requests so we call users.info rarely. */
export class Directory {
  private users = new Map<string, { at: number; person: Person }>();
  private bots = new Map<string, { at: number; name: string }>();
  private members = new Map<string, { at: number; ids: ReadonlySet<string> }>();
  private active = new Map<string, number>();

  /** Access grants have their own short lifetime, independent of cached display names. */
  async verifyAccess(slack: SlackApi, client: Pick<ClientRecord, "clientUserId" | "channels">): Promise<boolean> {
    const uid = client.clientUserId;
    if (!uid || !client.channels.length) return false;
    const started = Date.now();
    const deadline = started + 10_000;
    try {
      let checked = this.active.get(uid);
      if (checked === undefined || started - checked >= ACCESS_TTL_MS) {
        const { user } = await slack.call("users.info", { user: uid }, { deadline });
        if (user?.id !== uid || user.deleted !== false || user.is_bot || user.is_app_user) return false;
        checked = started;
        remember(this.active, uid, checked, 2_000);
        remember(this.users, uid, { at: checked, person: personFromSlackUser(user) }, MAX_MEMBERS);
      }
      // Losing any membership suspends the entire key until the configured roster matches again.
      let oldest = checked;
      for (const channel of client.channels) {
        if (!(await this.channelMemberIds(slack, channel.id, deadline)).has(uid)) return false;
        oldest = Math.min(oldest, this.members.get(channel.id)?.at ?? 0);
      }
      return Date.now() - oldest < ACCESS_TTL_MS;
    } catch (e) {
      if (e instanceof SlackError && ["user_not_found", "channel_not_found", "not_in_channel"].includes(e.code)) return false;
      throw e;
    }
  }

  async channelMemberIds(slack: SlackApi, channelId: string, deadline = Date.now() + 10_000): Promise<ReadonlySet<string>> {
    const hit = this.members.get(channelId);
    const at = Date.now();
    if (hit && at - hit.at < ACCESS_TTL_MS) return hit.ids;
    const ids = new Set<string>();
    let cursor: string | undefined;
    // Never authorize or disambiguate names using a partial directory.
    for (let page = 0; page < 50; page++) {
      const r = await slack.call("conversations.members", { channel: channelId, limit: 200, cursor }, { deadline });
      if (!Array.isArray(r.members)) break;
      for (const id of r.members) {
        if (typeof id !== "string") throw new SlackError("invalid_member", "Slack returned an invalid member.");
        ids.add(id);
      }
      if (ids.size > MAX_MEMBERS) break;
      cursor = r.response_metadata?.next_cursor || undefined;
      if (r.has_more && !cursor) break;
      if (!cursor) {
        remember(this.members, channelId, { at, ids }, 64);
        return ids;
      }
    }
    throw new SlackError("incomplete_directory", "Could not verify the complete channel membership.");
  }

  /** Past the deadline, unresolved profiles stay unknown. */
  async user(slack: SlackApi, id: string, deadline?: number): Promise<Person> {
    const hit = this.users.get(id);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.person;
    const fallback: Person = { id, name: "unknown", title: "", isBot: false, isGuest: false, deleted: false, unknown: true };
    if (deadline !== undefined && Date.now() > deadline) return fallback;
    try {
      const r = await slack.call("users.info", { user: id }, { deadline });
      if (r.user?.id !== id) return fallback;
      const person = personFromSlackUser(r.user);
      remember(this.users, id, { at: Date.now(), person }, MAX_MEMBERS);
      return person;
    } catch {
      return fallback;
    }
  }

  async many(slack: SlackApi, ids: Iterable<string>, deadline?: number): Promise<Map<string, Person>> {
    const out = new Map<string, Person>();
    const list = [...new Set(ids)];
    for (let i = 0; i < list.length; i += 8) {
      const chunk = list.slice(i, i + 8);
      const got = await Promise.all(chunk.map((id) => this.user(slack, id, deadline)));
      got.forEach((p, j) => out.set(chunk[j]!, p));
    }
    return out;
  }

  async botName(slack: SlackApi, botId: string, deadline?: number): Promise<string> {
    const hit = this.bots.get(botId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.name;
    if (deadline !== undefined && Date.now() > deadline) return botId;
    try {
      const r = await slack.call("bots.info", { bot: botId }, { deadline });
      const name = String(r.bot?.name ?? botId);
      remember(this.bots, botId, { at: Date.now(), name }, 1_000);
      return name;
    } catch {
      return botId;
    }
  }

  /** Members of one channel, as Person records (names, titles, bot flag only). */
  async channelMembers(slack: SlackApi, channelId: string): Promise<Person[]> {
    const ids = await this.channelMemberIds(slack, channelId);
    const people = await this.many(slack, ids, Date.now() + 15_000);
    return [...people.values()].filter((p) => !p.deleted);
  }
}
