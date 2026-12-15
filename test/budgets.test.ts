import { describe, expect, it } from "vitest";
import { ClientService, type Limits } from "../src/service.ts";
import { Directory } from "../src/people.ts";
import { SlackApi } from "../src/slack.ts";
import { ThreadCache } from "../src/threads.ts";
import { fileSlot } from "../src/file-scope.ts";
import { MAX_TEXT_OUT, pageText } from "../src/output.ts";
import { buildPermalink } from "../src/permalink.ts";
import { makeService } from "./helpers.ts";

const now = Math.floor(Date.now() / 1000);
const parent = `${now - 100}.000001`;
const first = `${now - 60}.000001`;
const last = `${now - 40}.000001`;
const channel = "C0PAT0001";
const link = buildPermalink("https://example.slack.com", channel, last);

async function setup(limits: Partial<Limits> = {}) {
  const { client, store, slack } = await makeService();
  const threads = new ThreadCache();
  const api = slack.api();
  const deps = { slack: api, store, directory: new Directory(), threads, limits };
  const svc = new ClientService(client, deps);
  slack.handlers["conversations.history"] = () => ({ ok: true, messages: [
    { ts: parent, reply_count: 2, latest_reply: last, text: "Topic" },
  ] });
  slack.handlers["conversations.replies"] = ({ cursor }) => cursor
    ? { ok: true, messages: [{ ts: last, thread_ts: parent, text: "reply two" }] }
    : { ok: true, messages: [{ ts: parent }, { ts: first, thread_ts: parent, text: "reply one" }],
        response_metadata: { next_cursor: "next" } };
  return { client, svc, slack, api, threads, store, deps };
}

describe("scan budgets", () => {
  it("includes every page and lookup, keeps partial matches and never caches a partial thread", async () => {
    const { svc, slack, threads } = await setup({ searchMaxCalls: 2 });
    const partial = await svc.searchMessages({ query: "reply" });
    expect(partial).toContain("CUT OFF:");
    expect(partial).toContain("reply one");
    expect(partial).not.toContain("reply two");
    expect(slack.calls).toHaveLength(2);
    expect(threads.size).toBe(0);
    const result = await svc.getMessage({ permalink: link });
    expect(result).toContain("reply two");
    expect(slack.callsTo("conversations.replies").at(-1)?.params.cursor).toBe("next");
  });

  it("reports missing history and reply cursors without caching incomplete threads", async () => {
    const { svc, slack, threads } = await setup();
    slack.handlers["conversations.history"] = () => ({
      ok: true, messages: [{ ts: parent, reply_count: 2, latest_reply: last }], has_more: true,
    });
    slack.handlers["conversations.replies"] = () => ({
      ok: true, messages: [{ ts: first, thread_ts: parent, text: "reply one" }], has_more: true,
    });
    const result = await svc.searchMessages({ query: "reply" });
    expect(result).toContain("history continuation cursor");
    expect(result).toContain("reply continuation cursor");
    expect(threads.size).toBe(0);
  });

  it("allows a complete thread to be cached when only the final workspace lookup is cut", async () => {
    const { svc, slack, threads } = await setup({ searchMaxCalls: 3 });
    const result = await svc.searchMessages({ query: "reply" });
    expect(result).toContain("2 matches");
    expect(result).toContain("CUT OFF:");
    expect(slack.calls).toHaveLength(3);
    expect(threads.size).toBe(1);
    expect(await svc.searchMessages({ query: "reply" })).not.toContain("CUT OFF:");
    expect(slack.callsTo("conversations.replies")).toHaveLength(2);
  });

  it("counts cached replies and fresh replies toward the message ceiling", async () => {
    const { svc, threads, deps, client } = await setup({ searchMaxMessages: 2 });
    const result = await svc.searchMessages({ query: "reply" });
    expect(result).toContain("1 match");
    expect(result).toContain("CUT OFF:");
    expect(threads.size).toBe(0);
    await new ClientService(client, { ...deps, limits: {} }).searchMessages({ query: "reply" });
    expect(threads.size).toBe(1);
    const cached = await svc.searchMessages({ query: "reply" });
    expect(cached).toContain("1 match");
    expect(cached).toContain("CUT OFF:");
    expect(cached).not.toContain("reply two");
  });

  it("does not spend extra calls on a 429 retry or parallel enrichment", async () => {
    const { client, deps, svc, slack } = await setup({ searchMaxCalls: 2 });
    const api = new SlackApi("test", async () => new Response("", { status: 429, headers: { "retry-after": "1" } }));
    const limited = new ClientService(client, { ...deps, slack: api, limits: { searchMaxCalls: 1 } });
    expect(await limited.recentActivity({})).toContain("CUT OFF:");
    expect(api.calls).toBe(1);
    slack.handlers["conversations.history"] = () => ({
      ok: true, messages: [{ ts: parent, user: "USTAFF1", text: "hi <@U0PATDOE01>" }],
    });
    expect(await svc.myMentions({})).toContain("CUT OFF:");
    expect(slack.calls).toHaveLength(2);
  });

  it("aborts a slow fetch at the scan deadline", async () => {
    const { client, deps } = await setup();
    const api = new SlackApi("test", (_, opts) => new Promise<Response>((_, reject) => {
      opts!.signal!.addEventListener("abort", () => reject(opts!.signal!.reason), { once: true });
    }));
    const svc = new ClientService(client, { ...deps, slack: api, limits: { searchBudgetMs: 30 } });
    expect(await svc.searchMessages({ query: "reply" })).toContain("CUT OFF:");
    expect(api.calls).toBe(1);
  });

  it("distinguishes unavailable replies and incomplete lookups from a deleted message", async () => {
    const { svc, slack } = await setup();
    slack.handlers["conversations.replies"] = () => ({ ok: false, error: "ratelimited" });
    await expect(svc.getMessage({ permalink: link })).rejects.toMatchObject({ code: "ratelimited" });
    slack.handlers["conversations.replies"] = () => ({ ok: true, messages: [], response_metadata: { next_cursor: "more" } });
    await expect(svc.getMessage({ permalink: link })).rejects.toThrow(/incomplete/);
  });

  it("clears locally changed threads immediately", async () => {
    const { svc, slack, threads, client, store } = await setup();
    await store.recordPosted(client.id, channel, "message", first);
    await svc.searchMessages({ query: "reply" });
    slack.handlers["chat.update"] = () => ({ ok: true });
    await svc.editMessage({ ts: first, text: "corrected" });
    expect(threads.size).toBe(0);
    slack.handlers["conversations.replies"] = () => ({ ok: true, messages: [{ ts: first, thread_ts: parent, text: "corrected" }] });
    expect(await svc.searchMessages({ query: "corrected" })).toContain("1 match");
    slack.handlers["chat.delete"] = () => ({ ok: true });
    await svc.deleteMessage({ ts: first });
    expect(threads.size).toBe(0);
  });
});

describe("memory bounds", () => {
  it("evicts the least recently used entry by bytes and skips oversize entries", () => {
    const cache = new ThreadCache(100, 10000, Date.now, 100);
    cache.set("C1", first, "v", [{ ts: first, text: "x".repeat(30) }]);
    cache.set("C2", last, "v", [{ ts: last, text: "x".repeat(30) }]);
    expect(cache.get("C1", first, "v")).toBeNull();
    cache.set("C1", first, "v", [{ ts: first, text: "x".repeat(110) }]);
    cache.deleteChannel("C1");
    expect(cache.get("C2", last, "v")).toHaveLength(1);
    expect(cache.size).toBe(1);
  });

  it("cancels chunked downloads as soon as the byte cap is exceeded", async () => {
    let cancelled = false;
    const api = new SlackApi("test", async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(3)); },
      cancel() { cancelled = true; },
    })));
    await expect(api.download("https://files.slack.com/test", 4)).rejects.toMatchObject({ code: "too_large" });
    expect(cancelled).toBe(true);
  });

  it("bounds concurrent file work and releases the slot after failure", async () => {
    const busy = new Error("busy");
    await expect(fileSlot(async () => {
      await expect(fileSlot(async () => 2, busy)).rejects.toThrow("busy");
      throw new Error("broken input");
    }, busy)).rejects.toThrow("broken input");
    expect(await fileSlot(async () => 3, busy)).toBe(3);
  });

  it("retains every character and the Slack cursor across text pages", () => {
    const text = "a".repeat(MAX_TEXT_OUT - 161) + "😊" + "b".repeat(MAX_TEXT_OUT) + "\n(more: cursor=next)";
    let offset = 0;
    let joined = "";
    for (let i = 0; i < 4; i++) {
      const page = pageText(text, offset);
      expect(page.length).toBeLessThanOrEqual(MAX_TEXT_OUT);
      expect(Buffer.from(page).toString("utf8")).toBe(page);
      const marker = page.match(/\n\n\[More text: .*offset=(\d+)\.\]$/);
      if (!marker) { joined += page; break; }
      joined += page.slice(0, marker.index);
      offset = Number(marker[1]);
    }
    expect(joined).toBe(text);
  });
});
