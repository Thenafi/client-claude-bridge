export interface ParsedPermalink {
  channelId: string;
  /** ts of the linked message itself */
  ts: string;
  /** ts of the thread parent when the link points into a thread */
  threadTs: string | null;
}

/** "p1734260000123456" -> "1734260000.123456" */
export function tsFromP(p: string): string | null {
  const m = /^p(\d{10})(\d{6})$/.exec(p);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** "1734260000.123456" -> "p1734260000123456" */
export function pFromTs(ts: string): string {
  return "p" + ts.replace(".", "");
}

export const TS_RE = /^\d{10}\.\d{6}$/;

/**
 * Parses both Slack permalink forms:
 *   https://x.slack.com/archives/C123/p1734260000123456
 *   https://x.slack.com/archives/C123/p1734260000123456?thread_ts=1734250000.000100&cid=C123
 * Also accepts app.slack.com/client/T…/C…/thread/C…-<ts> links.
 */
export function parsePermalink(input: string): ParsedPermalink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "slack.com" && !host.endsWith(".slack.com")) return null;

  const archives = /^\/archives\/([CGD][A-Z0-9]{2,})\/(p\d{16})\/?$/.exec(url.pathname);
  if (archives) {
    const ts = tsFromP(archives[2]!);
    if (!ts) return null;
    const threadParam = url.searchParams.get("thread_ts");
    let threadTs: string | null = null;
    if (threadParam) {
      if (!TS_RE.test(threadParam)) return null;
      threadTs = threadParam;
    }
    const cid = url.searchParams.get("cid");
    if (cid && cid !== archives[1]) return null;
    return { channelId: archives[1]!, ts, threadTs };
  }

  const client = /^\/client\/T[A-Z0-9]+\/([CGD][A-Z0-9]{2,})\/thread\/([CGD][A-Z0-9]{2,})-(\d{10}\.\d{6})\/?$/.exec(
    url.pathname,
  );
  if (client) {
    if (client[1] !== client[2]) return null;
    return { channelId: client[1]!, ts: client[3]!, threadTs: client[3]! };
  }
  return null;
}

export function buildPermalink(workspaceUrl: string, channelId: string, ts: string, threadTs?: string | null): string {
  const base = `${workspaceUrl.replace(/\/+$/, "")}/archives/${channelId}/${pFromTs(ts)}`;
  if (threadTs && threadTs !== ts) return `${base}?thread_ts=${threadTs}&cid=${channelId}`;
  return base;
}
