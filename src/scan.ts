import type { SlackMessage } from "./format.ts";
import { SlackError, type ScanBudget, type SlackApi } from "./slack.ts";
import { threadVersion, type ThreadCache } from "./threads.ts";

export interface Scan {
  top: SlackMessage[];
  all: SlackMessage[];
  threads: number;
  scanned: number;
  fromCache: number;
  skipped: number;
  cutReasons: string[];
}

/** Only called after channel selection. Complete threads can be reused by later scans. */
export async function scanChannel(
  slack: SlackApi, cache: ThreadCache, channel: string, budget: ScanBudget,
  maxMessages: number, oldest: number, parentsOldest = oldest, includeReplies = true,
): Promise<Scan> {
  const top: SlackMessage[] = [];
  const replies: SlackMessage[] = [];
  const cutReasons: string[] = [];
  let bytes = 0;
  const accept = (m: SlackMessage): boolean => {
    bytes += Buffer.byteLength(JSON.stringify(m));
    if (top.length + replies.length >= maxMessages || bytes > 8 * 1024 * 1024 || Date.now() >= budget.deadline) {
      cutReasons.push("message, memory or time limit reached");
      return false;
    }
    return true;
  };
  function cut(e: unknown, where: string) {
    if (!(e instanceof SlackError)) throw e;
    if (e.code === "ratelimited") cutReasons.push(`Slack rate limit while reading ${where}`);
    else if (e.code === "scan_limit") cutReasons.push(`time or call limit while reading ${where}`);
    else throw e;
  }
  let cursor: string | undefined;
  try {
    history: do {
      const remaining = maxMessages - top.length;
      if (remaining <= 0) {
        cutReasons.push("message limit reached during history");
        break;
      }
      const r = await slack.call("conversations.history", {
        channel, oldest: parentsOldest, limit: Math.min(200, remaining), cursor,
      });
      for (const m of r.messages as SlackMessage[]) {
        if (m.thread_ts && m.thread_ts !== m.ts) continue;
        if (!accept(m)) break history;
        top.push(m);
      }
      cursor = r.response_metadata?.next_cursor || undefined;
      if (r.has_more && !cursor) cutReasons.push("Slack omitted a history continuation cursor");
    } while (cursor);
  } catch (e) {
    cut(e, "channel history");
  }

  const threads = includeReplies ? top
    .filter((m) => (m.reply_count ?? 0) > 0 && m.latest_reply && Number(m.latest_reply) >= oldest)
    .sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply)) : [];
  let scanned = 0, fromCache = 0, skipped = 0;
  thread: for (const t of threads) {
    const version = threadVersion(t);
    const cached = cache.get(channel, t.ts, version);
    if (cached) {
      for (const m of cached) {
        if (!accept(m)) break thread;
        replies.push(m);
      }
      scanned++;
      fromCache++;
      continue;
    }
    const start = replies.length;
    const generation = cache.generation;
    cursor = undefined;
    try {
      do {
        const remaining = maxMessages - top.length - replies.length;
        if (remaining <= 0) {
          cutReasons.push("message limit reached during replies");
          break thread;
        }
        const r: { messages: SlackMessage[]; has_more?: boolean; response_metadata?: { next_cursor?: string } } = await slack.call("conversations.replies", {
          channel, ts: t.ts, limit: Math.min(200, remaining + 1), cursor,
        });
        for (const m of r.messages) {
          if (m.ts === t.ts) continue;
          if (!accept(m)) break thread;
          replies.push(m);
        }
        cursor = r.response_metadata?.next_cursor || undefined;
        if (r.has_more && !cursor) {
          cutReasons.push("Slack omitted a reply continuation cursor");
          break thread;
        }
      } while (cursor);
      if (version && generation === cache.generation) cache.set(channel, t.ts, version, replies.slice(start));
      scanned++;
    } catch (e) {
      if (e instanceof SlackError && (e.code === "thread_not_found" || e.code === "message_not_found")) {
        replies.length = start;
        cache.delete(channel, t.ts);
        skipped++;
        continue;
      }
      cut(e, "thread replies");
      break;
    }
  }
  return {
    top, all: [...top, ...replies].filter((m) => Number(m.ts) >= oldest),
    threads: threads.length, scanned, fromCache, skipped, cutReasons,
  };
}
