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

      const auth = await authenticate(deps.store, pathname, req.headers.authorization);
      if (!auth.ok) return plain(res, auth.status, auth.body);

      if (req.method !== "POST") return plain(res, 405, "Method not allowed\n", { Allow: "POST" });

      const body = await readJson(req);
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
