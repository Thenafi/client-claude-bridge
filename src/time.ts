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
  const invalid = () => new Error("Can't read the time. Use 7d, 2026-12-01, or 2026-12-01T09:00:00-05:00.");
  const rel = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { m: 60, min: 60, h: 3600, d: 86400, w: 604800 }[rel[2] as "m" | "min" | "h" | "d" | "w"];
    const value = Math.floor(nowMs / 1000 - n * unit);
    if (!Number.isFinite(value) || value < Date.UTC(1000, 0, 1) / 1000) throw invalid();
    return value;
  }
  if (s === "today" || s === "yesterday") {
    // Subtract a calendar day before resolving the offset. A local day can be 23 or 25 hours.
    const wall = new Date(nowMs + tzOffsetMinutes(nowMs, tz) * 60_000);
    if (s === "yesterday") wall.setUTCDate(wall.getUTCDate() - 1);
    return localToEpoch(wall.setUTCHours(0, 0, 0, 0), tz);
  }
  if (/^\d{9,10}(\.\d+)?$/.test(s)) return Math.floor(Number(s));
  const date = /^(\d{4}-\d{2}-\d{2})(?:[t ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!date) throw invalid();
  const ymd = date[1]!;
  const hms = (date[2] ?? "00:00").slice(0, 8);
  const wall = Date.parse(`${ymd}T${hms}Z`);
  // Date.parse can normalize invalid calendar dates and 24:00 into the following day.
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== ymd || wall < Date.UTC(1000, 0, 1)) {
    throw invalid();
  }
  if (!date[3]) return localToEpoch(wall, tz);
  const ms = Date.parse(`${ymd}T${hms}${date[3]}`);
  if (!Number.isFinite(ms)) throw invalid();
  return ms / 1000;
}

/** Try the offsets on both sides of the requested wall time and keep only exact round trips. */
function localToEpoch(wall: number, tz: string): number {
  const day = 86_400_000;
  const offsets = new Set([tzOffsetMinutes(wall - day, tz), tzOffsetMinutes(wall + day, tz)]);
  const matches = [...offsets]
    .map((offset) => wall - offset * 60_000)
    .filter((ms) => ms + tzOffsetMinutes(ms, tz) * 60_000 === wall);
  if (!matches.length) throw new Error("Can't read the time. That local time does not exist. Choose another time.");
  if (matches.length > 1) throw new Error("Can't read the time. That local time occurs twice. Include an explicit UTC offset.");
  return matches[0]! / 1000;
}
