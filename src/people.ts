import type { SlackApi } from "./slack.ts";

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

/** Process-wide cache of names. Shared across requests so we call users.info rarely. */
export class Directory {
  private users = new Map<string, { at: number; person: Person }>();
  private bots = new Map<string, { at: number; name: string }>();

  /** `deadline` (epoch ms): past it, unknown users fall back to their id instead of waiting on Slack. */
  async user(slack: SlackApi, id: string, deadline?: number): Promise<Person> {
    const hit = this.users.get(id);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.person;
    const fallback: Person = { id, name: id, title: "", isBot: false, isGuest: false, deleted: false };
    if (deadline !== undefined && Date.now() > deadline) return fallback;
    try {
      const r = await slack.call("users.info", { user: id }, { deadline });
      const person = personFromSlackUser(r.user);
      this.users.set(id, { at: Date.now(), person });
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
      this.bots.set(botId, { at: Date.now(), name });
      return name;
    } catch {
      return botId;
    }
  }

  /** Members of one channel, as Person records (names, titles, bot flag only). */
  async channelMembers(slack: SlackApi, channelId: string, cap = 500): Promise<Person[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await slack.call("conversations.members", { channel: channelId, limit: 200, cursor });
      ids.push(...(r.members as string[]));
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor && ids.length < cap);
    const people = await this.many(slack, ids.slice(0, cap));
    return [...people.values()].filter((p) => !p.deleted);
  }
}
