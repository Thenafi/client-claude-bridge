import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHandler } from "../src/app.ts";
import { Directory } from "../src/people.ts";
import { ThreadCache } from "../src/threads.ts";
import { buildInstructions } from "../src/tools.ts";
import { PAT_KEY, BOB_KEY, fakeMedia, FakeSlack, makeStore, OFF_KEY } from "./helpers.ts";

let server: Server;
let base: string;
const logs: string[] = [];
const origError = console.error;
const origLog = console.log;

beforeAll(async () => {
  const store = await makeStore();
  const slack = new FakeSlack();
  server = createServer(createHandler({ store, slack: () => slack.api(), directory: new Directory(), threads: new ThreadCache(), media: fakeMedia }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.error = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
});
afterAll(() => {
  console.error = origError;
  console.log = origLog;
  server.close();
});

const rpc = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

describe("HTTP surface", () => {
  it("401 with a plain body and no WWW-Authenticate for missing/unknown/disabled keys", async () => {
    for (const [path, h] of [
      ["/mcp", {}],
      ["/mcp/unknownkey_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", {}],
      ["/mcp", { authorization: `Bearer ${OFF_KEY}` }],
    ] as const) {
      const r = await rpc(path, init, h);
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBeNull();
      expect(r.headers.get("content-type")).toMatch(/text\/plain/);
    }
  });

  it("serves no OAuth discovery endpoints", async () => {
    for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await fetch(base + p);
      expect(r.status).toBe(404);
      expect(r.headers.get("www-authenticate")).toBeNull();
    }
  });

  it("initialize works with the key in the path and returns per-client instructions", async () => {
    const r = await rpc(`/mcp/${PAT_KEY}`, init);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.result.instructions).toContain("This connector works in Pat Doe's Slack channel");
    expect(j.result.instructions).toContain("'Pat's Claude'");
    expect(j.result.instructions).toContain("Keep units separate.");
  });

  it("works with a Bearer key too", async () => {
    const r = await rpc("/mcp", init, { authorization: `Bearer ${PAT_KEY}` });
    expect(r.status).toBe(200);
  });

  it("lists 21 tools with hints; one-channel clients get no channel argument", async () => {
    const j = await (await rpc(`/mcp/${PAT_KEY}`, list)).json();
    const tools = j.result.tools as any[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_reaction", "delete_file", "delete_message", "delete_scheduled_message", "edit_message", "get_message",
      "list_bookmarks", "list_files", "list_members", "list_pins", "list_scheduled_messages", "my_mentions",
      "read_file", "read_messages", "read_thread", "recent_activity", "remove_reaction", "schedule_message",
      "search_messages", "send_message", "upload_file",
    ]);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const n of ["read_messages", "read_thread", "get_message", "search_messages", "list_files", "read_file", "list_members",
      "recent_activity", "my_mentions", "list_pins", "list_bookmarks", "list_scheduled_messages"]) {
      expect(by[n].annotations.readOnlyHint).toBe(true);
    }
    expect(by.delete_message.annotations.destructiveHint).toBe(true);
    expect(by.delete_file.annotations.destructiveHint).toBe(true);
    expect(by.remove_reaction.annotations.destructiveHint).toBe(true);
    expect(by.delete_scheduled_message.annotations.destructiveHint).toBe(true);
    for (const t of tools) {
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toContain("channel");
      expect(JSON.stringify(t.inputSchema)).not.toMatch(/channel_id/);
    }
  });

  it("multi-channel clients choose by name from their own list only", async () => {
    const j = await (await rpc(`/mcp/${BOB_KEY}`, list)).json();
    const read = (j.result.tools as any[]).find((t) => t.name === "read_messages");
    expect(read.inputSchema.properties.channel.enum).toEqual(["b001-cabin", "b001-lakehouse"]);
  });

  it("never logs the key", async () => {
    await rpc(`/mcp/${PAT_KEY}`, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_messages", arguments: {} } });
    await rpc(`/mcp/${PAT_KEY}`, "not json");
    expect(logs.join("\n")).not.toContain(PAT_KEY);
  });
});

describe("instructions", () => {
  it("are built per client", () => {
    const text = buildInstructions({
      id: "x", name: "Pat Doe", enabled: true, clientUserId: null, timezone: "UTC", postAsName: "Pat's Claude",
      postAsIconUrl: null, contextText: "Ctx.", channels: [{ id: "C1", name: "c" }],
    }, "Acme");
    expect(text).toBe(
      "This connector works in Pat Doe's Slack channel with the Acme team. Anything you post appears as " +
        "'Pat's Claude', not from Pat Doe's own account; write as Pat Doe's assistant, never as Pat Doe. " +
        "You are assisting Pat Doe: in results their own messages are marked [client], posts marked " +
        "[bot, posted through this connector] were made here on their behalf, other [bot] posts are automated apps, " +
        "and unmarked authors are team members. list_members shows who's who with job titles. Ctx. Read the whole " +
        "thread before saying something is unanswered, and cite permalinks. Show Pat Doe the exact text and get an " +
        "OK before posting, editing or deleting.",
    );
  });
});
