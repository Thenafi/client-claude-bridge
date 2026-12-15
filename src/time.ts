/** Offset of `tz` from UTC at instant `ms`, in minutes (e.g. -300 for New York in winter). */
export function tzOffsetMinutes(ms: number, tz: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");

/** Slack ts or epoch seconds -> "2026-12-15T06:10:00-05:00" in the given zone. */
export function isoInTz(epochSeconds: number | string, tz: string): string {
  const ms = Math.floor(Number(epochSeconds) * 1000);
  const off = tzOffsetMinutes(ms, tz);
  const local = new Date(ms + off * 60000);
  const sign = off < 0 ? "-" : "+";
  return (
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}` +
    `${sign}${pad(Math.trunc(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

/**
 * Parses a time the client gave us into epoch seconds:
 *   "90d", "12h", "2w", "30m" (ago), "today", "yesterday",
 *   "2026-12-01" or "2026-12-01 09:30" (in the client's zone), full ISO with offset or Z,
 *   or a Slack ts / epoch seconds.
 */
export function parseTimeInput(input: string, tz: string, nowMs = Date.now()): number {
  const s = input.trim().toLowerCase();
  const rel = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { m: 60, min: 60, h: 3600, d: 86400, w: 604800 }[rel[2] as "m" | "min" | "h" | "d" | "w"];
    return Math.floor(nowMs / 1000 - n * unit);
  }
  if (s === "today" || s === "yesterday") {
    const ymd = isoInTz(nowMs / 1000, tz).slice(0, 10);
    const start = localToEpoch(ymd, "00:00:00", tz);
    return s === "today" ? start : start - 86400;
  }
  if (/^\d{9,10}(\.\d+)?$/.test(s)) return Math.floor(Number(s));
  const naive = /^(\d{4}-\d{2}-\d{2})(?:[t ](\d{2}:\d{2}(?::\d{2})?))?$/.exec(s);
  if (naive) return localToEpoch(naive[1]!, naive[2] ?? "00:00:00", tz);
  const ms = Date.parse(input.trim());
  if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  throw new Error(`Can't read the time "${input}". Use e.g. 7d, 2026-12-01, or 2026-12-01T09:00:00-05:00.`);
}

function localToEpoch(ymd: string, hms: string, tz: string): number {
  const [y, mo, d] = ymd.split("-").map(Number) as [number, number, number];
  const [h, mi, se = 0] = hms.split(":").map(Number) as [number, number, number?];
  const guess = Date.UTC(y, mo - 1, d, h, mi, se);
  // Two passes handle DST edges well enough for "since/until" filters.
  let off = tzOffsetMinutes(guess, tz);
  off = tzOffsetMinutes(guess - off * 60000, tz);
  return Math.floor((guess - off * 60000) / 1000);
}
