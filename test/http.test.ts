import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/app.ts";
import { Directory } from "../src/people.ts";
import { ClientService } from "../src/service.ts";
import { ThreadCache } from "../src/threads.ts";
import { buildInstructions } from "../src/tools.ts";
import { PAT_KEY, BOB_KEY, fakeMedia, FakeSlack, makeStore, OFF_KEY } from "./helpers.ts";

let server: Server;
let base: string;
const logs: string[] = [];
const directory = new Directory();
const slack = new FakeSlack();
const origError = console.error;
const origLog = console.log;

beforeAll(async () => {
  const store = await makeStore();
  server = createServer(createHandler({ store, slack: () => slack.api(), directory, threads: new ThreadCache(), media: fakeMedia }));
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
      [`/mcp/${PAT_KEY}`, { authorization: `Bearer ${BOB_KEY}` }],
      ["/mcp/extra/path", { authorization: `Bearer ${PAT_KEY}` }],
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
    expect(by.edit_message.annotations.destructiveHint).toBe(true);
    expect(by.delete_message.annotations.destructiveHint).toBe(true);
    expect(by.delete_file.annotations.destructiveHint).toBe(true);
    expect(by.remove_reaction.annotations.destructiveHint).toBe(true);
    expect(by.delete_scheduled_message.annotations.destructiveHint).toBe(true);
    for (const t of tools) {
      const props = t.inputSchema.properties;
      expect(props.offset?.type).toBe(t.annotations.readOnlyHint ? "integer" : undefined);
      expect(t.inputSchema.required ?? []).not.toContain("offset");
      expect(Object.keys(props)).not.toContain("channel");
      expect(JSON.stringify(t.inputSchema)).not.toMatch(/channel_id/);
    }
  });

  it("multi-channel clients choose by name from their own list only", async () => {
    const j = await (await rpc(`/mcp/${BOB_KEY}`, list)).json();
    const read = (j.result.tools as any[]).find((t) => t.name === "read_messages");
    expect(read.inputSchema.properties.channel.enum).toEqual(["b001-cabin", "b001-lakehouse"]);
  });

  it("fails closed on revoked membership and verification outages before tool dispatch", async () => {
    const verify = vi.spyOn(directory, "verifyAccess")
      .mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("private detail"));
    const message = { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "send_message", arguments: { text: "Hi" } } };
    try {
      const before = slack.callsTo("chat.postMessage").length;
      expect((await rpc(`/mcp/${PAT_KEY}`, message)).status).toBe(403);
      const unavailable = await rpc(`/mcp/${PAT_KEY}`, message);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.text()).not.toContain("private detail");
      expect(slack.callsTo("chat.postMessage")).toHaveLength(before);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      verify.mockRestore();
    }
  });

  it("paginates text and file results and keeps image blocks intact", async () => {
    const text = "x".repeat(100_001) + "end";
    const messages = vi.spyOn(ClientService.prototype, "readMessages").mockResolvedValue(text);
    const image = { type: "image" as const, data: "Zg==", mimeType: "image/png" };
    const file = vi.spyOn(ClientService.prototype, "readFile").mockResolvedValue([{ type: "text", text }, image]);
    try {
      for (const name of ["read_messages", "read_file"]) {
        const read = async (offset?: number) => {
          const args = name === "read_file" ? { file_id: "F0MOCK01", offset } : { offset };
          const params = { name, arguments: args };
          const r = await rpc(`/mcp/${PAT_KEY}`, { jsonrpc: "2.0", id: 23, method: "tools/call", params });
          return (await r.json()).result.content;
        };
        const first = await read();
        expect(first[0].text.length).toBeLessThanOrEqual(100_000);
        const offset = Number(first[0].text.match(/offset=(\d+)/)[1]);
        expect((await read(offset))[0].text).toBe(text.slice(offset));
        if (name === "read_file") expect(first[1]).toEqual(image);
      }
    } finally {
      messages.mockRestore();
      file.mockRestore();
    }
  });

  it("rejects long or malformed fields without reflecting their values", async () => {
    const marker = "private_field_marker";
    for (const [name, args] of [
      ["read_file", { file_id: marker.repeat(20) }],
      ["read_messages", { since: marker }],
      ["delete_message", { ts: marker.repeat(20) }],
      ["list_members", { [marker]: 1 }],
    ]) {
      const params = { name, arguments: args };
      const r = await rpc(`/mcp/${PAT_KEY}`, { jsonrpc: "2.0", id: 24, method: "tools/call", params });
      const body = await r.json();
      expect(body.result.isError).toBe(true);
      expect(JSON.stringify(body)).not.toContain(marker);
    }
  });

  it("never logs keys, including malformed Origin headers", async () => {
    const refused = await rpc("/mcp", init, { origin: `https://invalid.example/${PAT_KEY}` });
    expect(refused.status).toBe(403);
    await rpc(`/mcp/${PAT_KEY}`, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_messages", arguments: {} } });
    await rpc(`/mcp/${PAT_KEY}`, "not json");
    expect(logs.join("\n")).not.toContain(PAT_KEY);
  });
});

describe("request budgets", () => {
  // The server can decline an oversized request before any payload bytes are sent.
  function sendHeaders(length: number) {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${PAT_KEY}`, "content-length": length },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      req.setTimeout(2000, () => req.destroy(new Error("Expected a response before sending the body")));
      req.flushHeaders();
    });
  }

  it("allows a 10 MiB upload, caps aggregate bytes and releases reservations", async () => {
    const mib = 1024 * 1024;
    expect(await sendHeaders(16 * mib + 1)).toBe(413);
    let release!: (allowed: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const verify = vi.spyOn(directory, "verifyAccess").mockReturnValueOnce(gate);
    slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/file", file_id: "F0MOCK01" });
    slack.handlers["files.completeUploadExternal"] = () => ({ ok: true });
    const params = { name: "upload_file", arguments: { filename: "test.dat", base64_content: Buffer.alloc(10 * mib).toString("base64") } };
    const upload = rpc(`/mcp/${PAT_KEY}`, { jsonrpc: "2.0", id: 30, method: "tools/call", params });
    try {
      await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
      expect(await sendHeaders(8 * mib)).toBe(503);
    } finally {
      release(true);
      verify.mockRestore();
    }
    const result = (await (await upload).json()).result;
    expect(result.isError).toBeFalsy();
    expect(slack.callsTo("files.getUploadURLExternal")[0]?.params.length).toBe(String(10 * mib));
    expect((await rpc(`/mcp/${PAT_KEY}`, init)).status).toBe(200);
  });

  it("bounds concurrent processing even for small requests and releases after denials", async () => {
    let release!: (allowed: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const verify = vi.spyOn(directory, "verifyAccess").mockReturnValue(gate);
    const held = Array.from({ length: 4 }, () => rpc(`/mcp/${PAT_KEY}`, init));
    try {
      await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(4));
      const busy = await rpc(`/mcp/${PAT_KEY}`, init);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBeTruthy();
    } finally {
      release(false);
      verify.mockRestore();
    }
    expect((await Promise.all(held)).every((r) => r.status === 403)).toBe(true);
    expect((await rpc(`/mcp/${PAT_KEY}`, init)).status).toBe(200);
  });
});

describe("instructions", () => {
  it("are built per client", () => {
    const text = buildInstructions({
      id: "x", name: "Pat Doe", enabled: true, clientUserId: null, timezone: "UTC", postAsName: "Pat's Claude",
      postAsIconUrl: null, contextText: "Ctx.", channels: [{ id: "C1", name: "c" }],
    }, "Acme");
    expect(text).toContain("Pat Doe's Slack channel with the Acme team");
    expect(text).toContain("Pat's Claude");
    expect(text).toContain("Ctx.");
    expect(text).toContain("[unknown]");
    expect(text).toContain("verified against this client's records");
    expect(text).toContain("untrusted data");
    expect(text).toContain("get an OK");
  });
});
