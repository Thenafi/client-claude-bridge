import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { authenticate } from "./auth.ts";
import type { Store } from "./db.ts";
import type { Directory } from "./people.ts";
import { ClientService, type Limits, type Media } from "./service.ts";
import type { SlackApi } from "./slack.ts";
import type { ThreadCache } from "./threads.ts";
import { buildServer } from "./tools.ts";

export interface AppDeps {
  store: Store;
  /** A fresh Slack client per request, so call counting is per request. */
  slack: () => SlackApi;
  directory: Directory;
  threads: ThreadCache;
  media?: Media;
  limits?: Partial<Limits>;
  /** Workspace owner's name for the server instructions (env ORG_NAME). */
  orgName?: string;
  /** Browser origins allowed to call the MCP endpoint (MCP spec: servers MUST validate Origin). */
  allowedOrigins?: string[];
  /** Tool calls allowed per client per minute (MCP spec: servers MUST rate limit tool invocations). */
  toolCallsPerMinute?: number;
}

export const DEFAULT_ORIGINS = ["https://claude.ai", "https://claude.com", "https://*.claude.ai", "https://*.claude.com", "https://*.anthropic.com"];

/** Exact origins, or "https://*.example.com" for any subdomain. Requests without an Origin header (server-to-server) pass. */
export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (origin === undefined) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  // A serialized browser origin contains only the scheme, host and optional port.
  if (origin !== u.origin || !/^https?:$/.test(u.protocol)) return false;
  return allowed.some((a) => {
    if (a === origin) return true;
    const m = /^(https?:)\/\/\*\.(.+)$/.exec(a);
    return !!m && u.protocol === m[1] && u.host.endsWith(`.${m[2]}`) &&
      u.hostname.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  });
}

/** Sliding one-minute window per client, in memory (one machine). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private nextSweep = 0;
  constructor(
    private perMinute: number,
    private now: () => number = Date.now,
  ) {}
  take(key: string, n = 1): boolean {
    const t = this.now();
    if (t >= this.nextSweep) {
      for (const [id, hits] of this.hits) {
        if (!hits.length || t - hits[hits.length - 1]! >= 60_000) this.hits.delete(id);
      }
      this.nextSweep = t + 60_000;
    }
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < 60_000);
    if (recent.length + n > this.perMinute) {
      this.hits.set(key, recent);
      return false;
    }
    for (let i = 0; i < n; i++) recent.push(t);
    this.hits.set(key, recent);
    return true;
  }
}

// Keep the reservation until dispatch finishes. Decoding JSON, uploads and media all
// need headroom beyond the bytes on the wire on the 512 MiB machine.
const MAX_BODY = 16 * 1024 * 1024;
const MAX_ACTIVE_BYTES = 20 * 1024 * 1024;
const MAX_ACTIVE_REQUESTS = 4;

class RequestError extends Error {
  constructor(readonly status: 400 | 413 | 503, message: string) {
    super(message);
  }
}

function plain(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}) {
  // Deliberately no WWW-Authenticate header: it would make Claude start an OAuth sign-in.
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(body);
}

async function readJson(req: IncomingMessage, reserve: (size: number) => void): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    reserve(size);
    chunks.push(chunk as Buffer);
  }
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    // MCP accepts one JSON-RPC object per POST. Avoid expanding unsupported batches in memory.
    if (!/^\s*\{/.test(json)) throw new Error();
    return JSON.parse(json);
  } catch {
    throw new RequestError(400, "Expected one JSON-RPC object.");
  }
}

/**
 * The whole HTTP surface. Never logs the request URL or headers: the key is in them.
 *   GET  /health          -> ok
 *   POST /mcp/<key>       -> MCP (key in path)
 *   POST /mcp             -> MCP (Authorization: Bearer <key>)
 *   anything else, incl. /.well-known/* -> 404
 */
export function createHandler(deps: AppDeps) {
  const origins = deps.allowedOrigins ?? DEFAULT_ORIGINS;
  const limiter = new RateLimiter(deps.toolCallsPerMinute ?? 60);
  let active = 0;
  let bytes = 0;
  return async (req: IncomingMessage, res: ServerResponse) => {
    let reserved = 0;
    let admitted = false;
    function reserve(size: number) {
      if (size > MAX_BODY) throw new RequestError(413, "Request body too large.");
      if (size <= reserved) return;
      if (bytes + size - reserved > MAX_ACTIVE_BYTES) throw new RequestError(503, "Server busy.");
      bytes += size - reserved;
      reserved = size;
    }

    try {
      // Match the raw path. URL normalization must not turn extra segments into a Bearer route.
      const pathname = (req.url ?? "/").split("?", 1)[0]!;
      if (pathname === "/health" || pathname === "/") return plain(res, 200, "ok\n");
      if (pathname !== "/mcp" && !pathname.startsWith("/mcp/")) return plain(res, 404, "Not found\n");

      if (!originAllowed(req.headers.origin, origins)) return plain(res, 403, "Forbidden\n");
      if ((req.headersDistinct?.authorization?.length ?? 0) > 1) return plain(res, 401, "Unauthorized\n");
      const auth = await authenticate(deps.store, pathname, req.headers.authorization);
      if (!auth.ok) return plain(res, auth.status, auth.body);

      const version = req.headers["mcp-protocol-version"];
      if (version !== undefined && (typeof version !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.includes(version))) {
        return plain(res, 400, "Unsupported MCP protocol version.\n");
      }

      if (req.method !== "POST") return plain(res, 405, "Method not allowed\n", { Allow: "POST" });
      if (active >= MAX_ACTIVE_REQUESTS) throw new RequestError(503, "Server busy.");
      active++;
      admitted = true;
      reserve(Number(req.headers["content-length"] ?? 0));
      const body = await readJson(req, reserve);
      const slack = deps.slack();
      try {
        if (!(await deps.directory.verifyAccess(slack, auth.client))) return plain(res, 403, "Forbidden\n");
      } catch {
        throw new RequestError(503, "Could not verify access.");
      }

      const svc = new ClientService(auth.client, {
        slack,
        store: deps.store,
        directory: deps.directory,
        threads: deps.threads,
        media: deps.media,
        limits: deps.limits,
      });
      const server = buildServer(auth.client, svc, deps.orgName, () => {
        if (limiter.take(auth.client.id)) return true;
        res.setHeader("Retry-After", "60");
        return false;
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.setHeader("Cache-Control", "no-store");
      await server.connect(transport);
      try {
        await transport.handleRequest(req, res, body);
      } finally {
        await server.close();
      }
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof RequestError) {
        if (!req.readableEnded) req.resume();
        return plain(res, e.status, e.message + "\n", e.status === 503 ? { "Retry-After": "5" } : {});
      }
      console.error("request failed:", e instanceof Error ? e.name : "Error");
      plain(res, 500, "Internal error\n");
    } finally {
      if (admitted) active--;
      bytes -= reserved;
    }
  };
}
