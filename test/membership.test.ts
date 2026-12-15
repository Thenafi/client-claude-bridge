import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/app.ts";
import { Directory } from "../src/people.ts";
import { ThreadCache } from "../src/threads.ts";
import { BOB_KEY, FakeSlack, makeStore, PAT_KEY } from "./helpers.ts";

const uid = "U0PATDOE01";
const primary = { id: "C0PAT0001", name: "lakeview" };
const secondary = { id: "C0PAT0002", name: "meadow" };
const client = { clientUserId: uid, channels: [primary] };
const both = { ...client, channels: [primary, secondary] };

function setup() {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const at = (elapsed: number) => clock.mockReturnValue(start + elapsed);
  const directory = new Directory();
  const slack = new FakeSlack();
  const check = (grant = client) => directory.verifyAccess(slack.api(), grant);
  return { directory, slack, check, at };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slack membership verification", () => {
  it("rechecks the guest's memberships after 30 seconds even with a warm display profile", async () => {
    const { directory, slack, check, at } = setup();
    expect(await check()).toBe(true);
    slack.handlers["conversations.members"] = () => ({ ok: true, members: ["USTAFF1", "UBOT"] });
    at(29_999);
    expect(await check()).toBe(true);
    expect(slack.callsTo("conversations.members")).toHaveLength(1);
    at(30_000);
    expect((await directory.user(slack.api(), uid)).name).toBe("Pat Doe");
    expect(slack.callsTo("users.info")).toHaveLength(1);
    expect(await check()).toBe(false);
    expect(slack.callsTo("conversations.members")).toHaveLength(2);
    expect(slack.callsTo("users.info")).toHaveLength(2);
  });

  it("checks deactivation independently of the display cache and channel roster", async () => {
    const { directory, slack, check, at } = setup();
    expect(await check()).toBe(true);
    slack.handlers["users.info"] = () => ({ ok: true, user: { id: uid, deleted: true } });
    at(30_001);
    expect((await directory.user(slack.api(), uid)).deleted).toBe(false);
    expect(await check()).toBe(false);
    expect(slack.callsTo("users.info")).toHaveLength(2);
  });

  it("requires the intended active human account", async () => {
    const { slack, check } = setup();
    for (const user of [
      { id: uid }, { id: "UOTHER", deleted: false },
      { id: uid, deleted: false, is_bot: true }, { id: uid, deleted: false, is_app_user: true },
    ]) {
      slack.handlers["users.info"] = () => ({ ok: true, user });
      expect(await check()).toBe(false);
    }
    slack.handlers["users.info"] = () => ({ ok: false, error: "user_not_found" });
    expect(await check()).toBe(false);
    expect(slack.callsTo("conversations.members")).toHaveLength(0);
  });

  it("follows the cursor for each channel and suspends the whole grant if one membership disappears", async () => {
    const { slack, check, at } = setup();
    let removed = false;
    slack.handlers["conversations.members"] = ({ channel, cursor }) => {
      if (!cursor) return { ok: true, members: ["UBOT"], response_metadata: { next_cursor: "next-" + channel } };
      expect(cursor).toBe("next-" + channel);
      return { ok: true, members: removed && channel === secondary.id ? [] : [uid] };
    };
    expect(await check(both)).toBe(true);
    expect(slack.callsTo("conversations.members")).toHaveLength(4);
    removed = true;
    at(30_000);
    expect(await check(both)).toBe(false);
    expect(await check(client)).toBe(true);
  });

  it.each(["users.info", "conversations.members"])("fails closed on a transient %s error and verifies again", async (method) => {
    const { slack, check, at } = setup();
    expect(await check()).toBe(true);
    at(30_000);
    const original = slack.handlers[method]!;
    slack.handlers[method] = () => ({ ok: false, error: "internal_error" });
    await expect(check()).rejects.toMatchObject({ code: "internal_error" });
    slack.handlers[method] = original;
    expect(await check()).toBe(true);
    expect(slack.callsTo(method)).toHaveLength(3);
  });

  it("rejects a partial roster with no continuation cursor", async () => {
    const { slack, check } = setup();
    slack.handlers["conversations.members"] = () => ({ ok: true, members: [uid], has_more: true });
    await expect(check()).rejects.toMatchObject({ code: "incomplete_directory" });
    slack.handlers["conversations.members"] = () => ({ ok: true, members: [] });
    expect(await check()).toBe(false);
  });

  it("does not cache a partial roster even when the first page includes the guest", async () => {
    const { slack, check } = setup();
    slack.handlers["conversations.members"] = ({ cursor }) => cursor
      ? { ok: false, error: "internal_error" }
      : { ok: true, members: [uid], response_metadata: { next_cursor: "next" } };
    await expect(check()).rejects.toMatchObject({ code: "internal_error" });
    slack.handlers["conversations.members"] = () => ({ ok: true, members: ["UBOT"] });
    expect(await check()).toBe(false);
    expect(slack.callsTo("conversations.members")).toHaveLength(3);
  });

  it("does not extend the original grant while checking an additional channel", async () => {
    const { slack, check, at } = setup();
    expect(await check()).toBe(true);
    at(29_999);
    slack.handlers["conversations.members"] = () => {
      at(30_001);
      return { ok: true, members: [uid] };
    };
    expect(await check(both)).toBe(false);
    expect(await check(both)).toBe(true);
  });

  it("denies a former member's still-enabled key at dispatch without affecting another guest", async () => {
    const { slack, directory, at } = setup();
    const server = createServer(createHandler({
      store: await makeStore(), directory, slack: () => slack.api(), threads: new ThreadCache(),
    }));
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const post = async (key: string, channel?: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_messages", arguments: { channel } } }),
      });
      if (response.ok) expect((await response.json()).result.isError).toBeFalsy();
      else await response.text();
      return response.status;
    };
    try {
      slack.handlers["conversations.history"] = () => ({ ok: true, messages: [] });
      expect(await post(PAT_KEY)).toBe(200);
      const members = slack.handlers["conversations.members"]!;
      slack.handlers["conversations.members"] = (p) => p.channel === primary.id ? { ok: true, members: ["UBOT"] } : members(p);
      at(30_000);
      expect(await post(PAT_KEY)).toBe(403);
      expect(await post(BOB_KEY, "b001-cabin")).toBe(200);
      expect(slack.callsTo("conversations.history").map((call) => call.params.channel)).toEqual([primary.id, "C0BOB0002"]);
    } finally {
      server.close();
    }
  });
});
