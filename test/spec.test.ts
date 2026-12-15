// MCP 2025-11-25 conformance for what this server implements (Streamable HTTP, stateless, JSON responses, tools only).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHandler, originAllowed, RateLimiter, DEFAULT_ORIGINS } from "../src/app.ts";
import { Directory } from "../src/people.ts";
import { ThreadCache } from "../src/threads.ts";
import { PAT_KEY, fakeMedia, FakeSlack, makeStore } from "./helpers.ts";

let server: Server;
let base: string;
const origError = console.error;

beforeAll(async () => {
  const store = await makeStore();
  const slack = new FakeSlack();
  slack.handlers["conversations.members"] = () => ({ ok: true, members: ["U0PATDOE01"] });
  server = createServer(
    createHandler({ store, slack: () => slack.api(), directory: new Directory(), threads: new ThreadCache(), media: fakeMedia, toolCallsPerMinute: 3 }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.error = () => {};
});
afterAll(() => {
  console.error = origError;
  server.close();
});

const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp/${PAT_KEY}`, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
const init = (v = "2025-11-25") => ({
  jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } },
});

describe("MCP spec: transport", () => {
  it("Origin: absent or allowed passes; present and unknown gets 403", async () => {
    expect((await post(init())).status).toBe(200);
    expect((await post(init(), { origin: "https://claude.ai" })).status).toBe(200);
    const bad = await post(init(), { origin: "https://evil.example" });
    expect(bad.status).toBe(403);
    expect(originAllowed("https://app.claude.ai", DEFAULT_ORIGINS)).toBe(true);
    expect(originAllowed("https://claude.ai.evil.example", DEFAULT_ORIGINS)).toBe(false);
    expect(originAllowed("http://claude.ai", DEFAULT_ORIGINS)).toBe(false);
    expect(originAllowed("null", DEFAULT_ORIGINS)).toBe(false);
    for (const origin of ["", "https://claude.ai/", "https://claude.ai/path", "https://user@claude.ai",
      "https://claude.ai?query", "https://claude.ai#fragment", "https://a..claude.ai", "https://a.claude.ai:8443"]) {
      expect(originAllowed(origin, DEFAULT_ORIGINS)).toBe(false);
      expect((await post(init(), { origin })).status).toBe(403);
    }
  });

  it("GET (no SSE stream offered) is 405", async () => {
    expect((await fetch(`${base}/mcp/${PAT_KEY}`, { headers: { accept: "text/event-stream" } })).status).toBe(405);
  });

  it("notifications get 202 with no body", async () => {
    const r = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": "2025-11-25" });
    expect(r.status).toBe(202);
    expect(await r.text()).toBe("");
  });

  it("unsupported MCP-Protocol-Version header gets 400", async () => {
    const r = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { "mcp-protocol-version": "1999-01-01" });
    expect(r.status).toBe(400);
    expect((await post(init(), { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
  });
});

describe("MCP spec: lifecycle and tools", () => {
  it("negotiates the latest version and describes itself", async () => {
    const r = await (await post(init("2025-11-25"))).json();
    expect(r.result.protocolVersion).toBe("2025-11-25");
    expect(r.result.capabilities.tools).toEqual({ listChanged: false });
    expect(r.result.serverInfo).toMatchObject({ name: "client-claude-bridge", title: "Client Claude Bridge", websiteUrl: expect.stringMatching(/^https:/) });
    expect(r.result.serverInfo.icons[0].src).toMatch(/^https:\/\/.+\.png$/);
    const old = await (await post(init("2025-06-18"))).json();
    expect(old.result.protocolVersion).toBe("2025-06-18");
    const unknown = await (await post(init("2099-01-01"))).json();
    expect(unknown.result.protocolVersion).toBe("2025-11-25");
  });

  it("tool names follow the naming rules; schemas are objects", async () => {
    const r = await (await post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, { "mcp-protocol-version": "2025-11-25" })).json();
    for (const t of r.result.tools) {
      expect(t.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
      expect(t.inputSchema.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.annotations).toBeDefined();
    }
  });

  it("invalid tool input comes back as an isError tool result; unknown tool as a JSON-RPC error", async () => {
    const bad = await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send_message", arguments: { text: 5 } } }, { "mcp-protocol-version": "2025-11-25" })).json();
    expect(bad.result.isError).toBe(true);
    expect(bad.error).toBeUndefined();
    const unknown = await (await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} } }, { "mcp-protocol-version": "2025-11-25" })).json();
    expect(unknown.error.code).toBe(-32602);
    expect(unknown.result).toBeUndefined();
    expect(JSON.stringify(unknown)).not.toContain("nope");
  });

  it("charges only validated calls, rejects batches, and still validates the transport when limited", async () => {
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_members", arguments: {} } });
    const batch = [call(6), { jsonrpc: "2.0", id: 7, method: "tools/list" }];
    expect((await post(batch)).status).toBe(400);
    expect((await post([call(8)])).status).toBe(400);
    expect((await post(call(9), { accept: "application/json" })).status).toBe(406);
    const invalid = await post({ ...call(10), params: { name: "list_members", arguments: { offset: -1 } } });
    expect((await invalid.json()).result.isError).toBe(true);
    for (const id of [11, 12, 13]) {
      const r = await (await post(call(id))).json();
      expect(r.result.isError).toBeFalsy();
      expect(r.result.content[0].text).toContain("members");
    }
    const limited = await post(call(14));
    expect(limited.headers.get("retry-after")).toBe("60");
    const j = await limited.json();
    expect(j.id).toBe(14);
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0].text).toMatch(/Too many actions/);
    expect((await post(batch)).status).toBe(400);
    expect((await post(call(15), { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
    expect((await post(call(16), { "content-type": "text/plain" })).status).toBe(415);
  });

  it("the limiter window slides", () => {
    let t = 0;
    const l = new RateLimiter(2, () => t);
    expect(l.take("a")).toBe(true);
    expect(l.take("a")).toBe(true);
    expect(l.take("a")).toBe(false);
    expect(l.take("b")).toBe(true);
    t = 60_001;
    expect(l.take("a")).toBe(true);
  });
});
