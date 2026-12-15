import { createHash, randomBytes } from "node:crypto";
import type { ClientRecord, Store } from "./db.ts";

/** A client key: 32 random bytes, base64url (43 chars). */
export function generateKey(): string {
  return randomBytes(32).toString("base64url");
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

const KEY_RE = /^[A-Za-z0-9_-]{20,128}$/;

/**
 * Pull the key from `/mcp/<key>` or `Authorization: Bearer <key>`.
 * Returns null for anything that is not a plausible key.
 */
export function extractKey(pathname: string, authorization: string | undefined): string | null {
  const bearer = authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  if (pathname === "/mcp") return bearer && KEY_RE.test(bearer) ? bearer : null;
  const m = /^\/mcp\/([^/]+)\/?$/.exec(pathname);
  if (m) {
    let candidate: string;
    try {
      candidate = decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
    // Never silently select one client's key over another's.
    if (authorization !== undefined && bearer !== candidate) return null;
    return KEY_RE.test(candidate) ? candidate : null;
  }
  return null;
}

export type AuthResult = { ok: true; client: ClientRecord } | { ok: false; status: 401; body: string };

const DENY = { ok: false, status: 401, body: "Unauthorized: missing, unknown or disabled connector key.\n" } as const;

export async function authenticate(
  store: Store,
  pathname: string,
  authorization: string | undefined,
): Promise<AuthResult> {
  const key = extractKey(pathname, authorization);
  if (!key) return DENY;
  const client = await store.findClientByKeyHash(hashKey(key));
  if (!client?.enabled || !client.clientUserId) return DENY;
  if (client.channels.length === 0) return DENY;
  return { ok: true, client };
}
