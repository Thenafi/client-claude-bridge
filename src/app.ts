import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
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
  if (!origin) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  const o = `${u.protocol}//${u.host}`;
  return allowed.some((a) => {
    if (a === o) return true;
    const m = /^(https?:)\/\/\*\.(.+)$/.exec(a);
    return !!m && u.protocol === m[1] && u.host.endsWith(`.${m[2]}`);
  });
}

/** Sliding one-minute window per client, in memory (one machine). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private perMinute: number,
    private now: () => number = Date.now,
  ) {}
  take(key: string, n = 1): boolean {
    const t = this.now();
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

function countToolCalls(body: unknown): number {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.filter((m) => m && typeof m === "object" && (m as any).method === "tools/call").length;
}

const MAX_BODY = 16 * 1024 * 1024;

function plain(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}) {
  // Deliberately no WWW-Authenticate header: it would make Claude start an OAuth sign-in.
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid json"), { status: 400 });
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
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        return plain(res, 400, "Bad request\n");
      }
      if (pathname === "/health" || pathname === "/") return plain(res, 200, "ok\n");
      if (pathname !== "/mcp" && !pathname.startsWith("/mcp/")) return plain(res, 404, "Not found\n");

      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (!originAllowed(origin, origins)) {
        // The Origin value is not secret; logging it helps spot a legitimate client being refused.
        console.error("refused origin:", origin?.slice(0, 100));
        return plain(res, 403, "Forbidden\n");
      }

      const auth = await authenticate(deps.store, pathname, req.headers.authorization);
      if (!auth.ok) return plain(res, auth.status, auth.body);

      if (req.method !== "POST") return plain(res, 405, "Method not allowed\n", { Allow: "POST" });

      const body = await readJson(req);
      const calls = countToolCalls(body);
      if (calls && !limiter.take(auth.client.id, calls)) {
        const text = "Too many actions in the last minute: this connector allows a limited number per minute. Wait a minute and try again.";
        const reply = (m: any) =>
          m?.method === "tools/call" && m.id !== undefined
            ? { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }], isError: true } }
            : null;
        const out = Array.isArray(body) ? body.map(reply).filter(Boolean) : reply(body);
        if (!out || (Array.isArray(out) && out.length === 0)) return plain(res, 429, `${text}\n`, { "Retry-After": "60" });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "60" });
        return res.end(JSON.stringify(out));
      }
      const svc = new ClientService(auth.client, {
        slack: deps.slack(),
        store: deps.store,
        directory: deps.directory,
        threads: deps.threads,
        media: deps.media,
        limits: deps.limits,
      });
      const server = buildServer(auth.client, svc, deps.orgName);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      const status = typeof e?.status === "number" ? e.status : 500;
      // Status and error name only: never the URL, headers or messages that might echo them.
      console.error("request failed:", status, e?.name ?? "Error");
      if (!res.headersSent) plain(res, status, status === 500 ? "Internal error\n" : `${e.message}\n`);
      else res.end();
    }
  };
}
