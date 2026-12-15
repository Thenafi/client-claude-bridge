import { describe, expect, it, vi } from "vitest";
import { Directory } from "../src/people.ts";
import { ClientService } from "../src/service.ts";
import { ThreadCache, threadVersion } from "../src/threads.ts";
import { fakeMedia, FakeSlack, makeService } from "./helpers.ts";

const NOW = Math.floor(Date.now() / 1000);

describe("thread cache", () => {
  it("refreshes when a reply is deleted (reply_count changes) and after the TTL", () => {
    let t = 0;
    const cache = new ThreadCache(10, 1000, () => t);
    cache.set("C1", "1.1", threadVersion({ latest_reply: "5.5", reply_count: 3 })!, [{ ts: "2.2", text: "door code 1234" }]);
    expect(cache.get("C1", "1.1", threadVersion({ latest_reply: "5.5", reply_count: 3 }))).toHaveLength(1);
    expect(cache.get("C1", "1.1", threadVersion({ latest_reply: "5.5", reply_count: 2 }))).toBeNull();
    cache.set("C1", "1.1", "5.5/3", []);
    t = 1001;
    expect(cache.get("C1", "1.1", "5.5/3")).toBeNull();
  });
});

function seedSearch(slack: FakeSlack, opts: { vanish?: boolean; users?: number } = {}) {
  const msgs = [
    { ts: `${NOW - 300}.000001`, user: "U0001", text: "gone thread", reply_count: 2, latest_reply: `${NOW - 10}.000001` },
    { ts: `${NOW - 200}.000001`, user: "U0002", text: "pool heater", reply_count: 1, latest_reply: `${NOW - 20}.000001` },
    ...Array.from({ length: opts.users ?? 0 }, (_, i) => ({ ts: `${NOW - 100 + i}.000002`, user: `U9${String(i).padStart(4, "0")}`, text: "unrelated chatter" })),
  ];
  slack.handlers["conversations.history"] = () => ({ ok: true, messages: msgs });
  slack.handlers["conversations.replies"] = (p) =>
    opts.vanish && p.ts === msgs[0]!.ts
      ? { ok: false, error: "thread_not_found" }
      : { ok: true, messages: [{ ts: p.ts }, { ts: `${NOW - 20}.000001`, thread_ts: p.ts, user: "U0003", text: "heater fixed" }] };
}

describe("search", () => {
  it("skips a thread deleted mid-scan instead of failing", async () => {
    const { svc, slack } = await makeService();
    seedSearch(slack, { vanish: true });
    const out = await svc.searchMessages({ query: "heater" });
    expect(out).toContain("1 deleted during the scan");
    expect(out).toContain("2 matches");
  });

  it("looks up names only for candidate matches, not every author scanned", async () => {
    const { svc, slack } = await makeService();
    seedSearch(slack, { users: 120 });
    await svc.searchMessages({ query: "heater" });
    const looked = slack.callsTo("users.info").map((c) => c.params.user);
    expect(looked.some((u) => u!.startsWith("U9"))).toBe(false);
    expect(looked.length).toBeLessThanOrEqual(3);
  });
});

describe("delete_file", () => {
  const FILE = "F0UPLOAD01";
  async function uploaded() {
    const ctx = await makeService();
    ctx.slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/u", file_id: FILE });
    ctx.slack.handlers["files.completeUploadExternal"] = () => ({ ok: true });
    await ctx.svc.uploadFile({ filename: "a.txt", text_content: "a" });
    return ctx;
  }
  it("rechecks a fresh upload and refuses when Slack still omits shares", async () => {
    const { svc, slack } = await uploaded();
    slack.handlers["files.info"] = () => ({ ok: true, file: { id: FILE, shares: {} } });
    await expect(svc.deleteFile({ file_id: FILE })).rejects.toThrow(/verify/);
    expect(slack.callsTo("files.info")).toHaveLength(2);
    expect(slack.callsTo("files.delete")).toHaveLength(0);
    expect(slack.callsTo("chat.delete")).toHaveLength(0);
  });
  it("treats a file already deleted in Slack as deleted and clears the record", async () => {
    const { svc, slack, store, client } = await uploaded();
    slack.handlers["files.info"] = () => ({ ok: false, error: "file_deleted" });
    await expect(svc.deleteFile({ file_id: FILE })).resolves.toContain("already deleted");
    expect(await store.findPosted(client.id, "file", FILE)).toEqual([]);
  });
  it("still refuses when the file now lives only in another channel", async () => {
    const { svc, slack } = await uploaded();
    slack.handlers["files.info"] = () => ({ ok: true, file: { id: FILE, shares: { private: { C0OTHER01: [] } } } });
    await expect(svc.deleteFile({ file_id: FILE })).rejects.toThrow(/verify/);
    expect(slack.callsTo("files.delete")).toHaveLength(0);
    expect(slack.callsTo("chat.delete")).toHaveLength(0);
  });
  it.each([
    { groups: ["C0OTHER01"] }, { ims: ["D0DIRECT01"] }, { has_more_shares: true },
    { skipped_shares: true }, { public_url_shared: true }, { private_channels_with_file_access_count: 2 },
    { shares: { private: { C0PAT0001: [{ts: "1734260000.000123"}], C0OTHER01: [{}] } } },
  ])("refuses mixed or incomplete shares %j", async (extra) => {
    const { svc, slack, store, client } = await uploaded();
    slack.handlers["files.info"] = () => ({ ok: true, file: {
      id: FILE, shares: { private: { C0PAT0001: [{ts: "1734260000.000123"}] } }, ...extra,
    } });
    await expect(svc.deleteFile({ file_id: FILE })).rejects.toThrow(/verify/);
    expect(slack.callsTo("files.delete")).toHaveLength(0);
    expect(slack.callsTo("chat.delete")).toHaveLength(0);
    expect(await store.findPosted(client.id, "file", FILE)).toEqual(["C0PAT0001"]);
  });
  it("never infers authorship from two missing user IDs", async () => {
    const { svc, slack } = await uploaded();
    const ts = "1734260000.000123";
    slack.handlers["auth.test"] = () => ({ ok: true, url: "https://example.slack.com" });
    slack.handlers["files.info"] = () => ({ ok: true, file: { id: FILE, shares: { private: { C0PAT0001: [{ ts }] } } } });
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts, user: null, files: [{ id: FILE }] }] });
    await expect(svc.deleteFile({ file_id: FILE })).rejects.toThrow(/original file post/);
    expect(slack.callsTo("chat.delete")).toHaveLength(0);
  });
  it("refuses a reshare made by someone else", async () => {
    const { svc, slack } = await uploaded();
    const ts = "1734260000.000123";
    slack.handlers["files.info"] = () => ({ ok: true, file: { id: FILE, shares: { private: { C0PAT0001: [{ ts }] } } } });
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts, user: "USTAFF1", files: [{ id: FILE }] }] });
    await expect(svc.deleteFile({ file_id: FILE })).rejects.toThrow(/original file post/);
    expect(slack.callsTo("chat.delete")).toHaveLength(0);
  });
});

describe("posted_items are keyed by channel", () => {
  it("the same ts in two of a client's channels is kept apart", async () => {
    const { BOB_KEY, makeStore } = await import("./helpers.ts");
    const { hashKey } = await import("../src/auth.ts");
    const store = await makeStore();
    const slack = new FakeSlack();
    const ts = `${NOW}.000001`;
    slack.handlers["chat.postMessage"] = () => ({ ok: true, ts });
    slack.handlers["chat.delete"] = () => ({ ok: true });
    const client = (await store.findClientByKeyHash(hashKey(BOB_KEY)))!;
    const svc = new ClientService(client, { slack: slack.api(), store, directory: new Directory(), threads: new ThreadCache(), media: fakeMedia });
    await svc.sendMessage({ channel: "b001-cabin", text: "a" });
    await svc.sendMessage({ channel: "b001-lakehouse", text: "b" });
    expect((await store.findPosted(client.id, "message", ts)).sort()).toEqual(["C0BOB0001", "C0BOB0002"]);
    await expect(svc.deleteMessage({ ts })).rejects.toThrow(/more than one of your channels/);
    await svc.deleteMessage({ ts, channel: "b001-cabin" });
    expect(slack.callsTo("chat.delete")[0]!.params.channel).toBe("C0BOB0002");
    expect(await store.findPosted(client.id, "message", ts)).toEqual(["C0BOB0001"]);
  });
});

describe("logging", () => {
  it("unexpected tool errors log the error name only", async () => {
    const { buildServer } = await import("../src/tools.ts");
    const { svc, client } = await makeService();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(svc, "readMessages").mockRejectedValue(new TypeError("leaky detail xoxb-123"));
    const server = buildServer(client, svc);
    const tool = (server as any)._registeredTools["read_messages"];
    const res = await tool.handler({ limit: 50 }, {});
    expect(res.isError).toBe(true);
    expect(JSON.stringify(spy.mock.calls)).not.toContain("leaky");
    spy.mockRestore();
  });
});
