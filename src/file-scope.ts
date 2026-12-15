import { TS_RE } from "./permalink.ts";

/** A file can be visible in several places. Include every share source Slack supplies. */
export function fileChannels(file: any): Set<string> {
  const ids = new Set<string>();
  for (const scope of ["public", "private"]) {
    const shares = file?.shares?.[scope];
    if (shares && typeof shares === "object") for (const id of Object.keys(shares)) ids.add(id);
  }
  for (const key of ["channels", "groups", "ims"]) {
    if (Array.isArray(file?.[key])) for (const id of file[key]) ids.add(String(id));
  }
  return ids;
}

/** A scoped message or pin can include a compact file without a share list.
 * When Slack does supply shares, they must agree with the enclosing channel. */
export function fileVisibleInPost(file: any, channel: string): boolean {
  if (!file?.id || file.mode === "tombstone" || file.file_access === "check_file_info") return false;
  const ids = fileChannels(file);
  return !ids.size || ids.has(channel);
}

/** Require one identifiable share. Never use this snapshot to authorize file-wide deletion. */
export function soleShare(file: any, channel: string): { ts: string; threadTs?: string } | null {
  const ids = fileChannels(file);
  if (ids.size !== 1 || !ids.has(channel) || file.has_more_shares || file.skipped_shares ||
      file.public_url_shared || file.is_external || file.mode === "tombstone" || file.file_access === "check_file_info" ||
      file.ims?.length || file.private_channels_with_file_access_count > (file.shares?.private?.[channel] ? 1 : 0)) return null;
  const records = [file.shares?.public?.[channel], file.shares?.private?.[channel]].filter(Boolean);
  if (records.length !== 1 || !Array.isArray(records[0]) || records[0].length !== 1) return null;
  const share = records[0][0];
  if (typeof share?.ts !== "string" || !TS_RE.test(share.ts)) return null;
  if (share.thread_ts && !TS_RE.test(share.thread_ts)) return null;
  return { ts: share.ts, threadTs: share.thread_ts };
}

/** One in-flight download/decoder per process on the small host. */
let busy = false;
export async function fileSlot<T>(read: () => Promise<T>, busyError: Error): Promise<T> {
  if (busy) throw busyError;
  busy = true;
  try {
    return await read();
  } finally {
    busy = false;
  }
}
