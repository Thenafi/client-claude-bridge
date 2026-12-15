import type { SlackMessage } from "./format.ts";

interface Entry {
  version: string;
  at: number;
  replies: SlackMessage[];
}

/** What identifies a thread's current state, as seen on its parent in conversations.history. */
export function threadVersion(parent: Pick<SlackMessage, "latest_reply" | "reply_count">): string | null {
  if (!parent.latest_reply) return null;
  return `${parent.latest_reply}/${parent.reply_count ?? 0}`;
}

/**
 * In-memory cache of thread replies, keyed by channel + parent ts.
 * An entry is reused only while the parent's latest_reply and reply_count are unchanged
 * (a new or deleted reply changes them) and for at most `ttlMs`, so edits and other
 * changes Slack doesn't surface on the parent stop being served after a short while.
 * Lives as long as the machine is awake; nothing goes to the database.
 * Keys include the channel id, and callers only ever pass a client's own channels.
 */
export class ThreadCache {
  private map = new Map<string, Entry>();

  constructor(
    private readonly maxThreads = 5000,
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  get(channelId: string, parentTs: string, version: string | null): SlackMessage[] | null {
    const key = `${channelId}:${parentTs}`;
    const e = this.map.get(key);
    if (!e) return null;
    if (!version || e.version !== version || this.now() - e.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, e); // refresh LRU position
    return e.replies;
  }

  set(channelId: string, parentTs: string, version: string, replies: SlackMessage[]): void {
    const key = `${channelId}:${parentTs}`;
    this.map.delete(key);
    this.map.set(key, { version, at: this.now(), replies });
    while (this.map.size > this.maxThreads) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  delete(channelId: string, parentTs: string): void {
    this.map.delete(`${channelId}:${parentTs}`);
  }

  get size(): number {
    return this.map.size;
  }
}
