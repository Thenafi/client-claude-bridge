import { describe, expect, it } from "vitest";
import { emojiName, GuardError } from "../src/service.ts";
import { makeService } from "./helpers.ts";

const NOW = Math.floor(Date.now() / 1000);
const MINE = "C0PAT0001";
const OTHER = "C0OTHER01";
const TS = `${NOW - 1000}.000100`;
const link = (ch: string, ts = TS) => `https://example.slack.com/archives/${ch}/p${ts.replace(".", "")}`;

describe("recent_activity", () => {
  it("includes old threads with new replies, newest activity first, and shows last activity", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({
      ok: true,
      messages: [
        { ts: `${NOW - 600}.000001`, user: "USTAFF1", text: "fresh announcement" },
        { ts: `${NOW - 40 * 86400}.000001`, user: "USTAFF1", text: "old thread, new reply", reply_count: 4, latest_reply: `${NOW - 60}.000001` },
        { ts: `${NOW - 30 * 86400}.000001`, user: "USTAFF1", text: "old and quiet", reply_count: 1, latest_reply: `${NOW - 29 * 86400}.000001` },
      ],
    });
    const out = await svc.recentActivity({ since: "24h" });
    expect(out).toContain("2 conversations active");
    expect(out.indexOf("old thread, new reply")).toBeLessThan(out.indexOf("fresh announcement"));
    expect(out).not.toContain("old and quiet");
    expect(out).toMatch(/4 replies, last \d{4}-\d\d-\d\dT/);
    expect(Number(slack.callsTo("conversations.history")[0]!.params.oldest)).toBeLessThanOrEqual(NOW - 89 * 86400);
  });
});

describe("my_mentions", () => {
  it("finds mentions of the client in messages and thread replies only", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({
      ok: true,
      messages: [
        { ts: `${NOW - 500}.000001`, user: "USTAFF1", text: "hey <@U0PATDOE01> check this", reply_count: 1, latest_reply: `${NOW - 100}.000001` },
        { ts: `${NOW - 400}.000001`, user: "USTAFF1", text: "no mention here" },
      ],
    });
    slack.handlers["conversations.replies"] = (p) => ({
      ok: true,
      messages: [{ ts: p.ts }, { ts: `${NOW - 100}.000001`, thread_ts: p.ts, user: "USTAFF1", text: "<@U0PATDOE01|pat> also this" }],
    });
    const out = await svc.myMentions({});
    expect(out).toContain("2 mentions of Pat Doe");
    expect(out).toContain("@Pat Doe check this");
    expect(out).not.toContain("no mention here");
  });
});

describe("pins and bookmarks", () => {
  it("only ever asks about the client's channel and drops items from elsewhere", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["pins.list"] = () => ({
      ok: true,
      items: [
        { type: "message", channel: MINE, message: { ts: TS, user: "USTAFF1", text: "Wifi: GuestNet" } },
        { type: "message", channel: OTHER, message: { ts: TS, user: "USTAFF1", text: "SECRET pin" } },
        { type: "file", channel: MINE, file: { id: "F0PINNED01", name: "rules.pdf" } },
      ],
    });
    slack.handlers["bookmarks.list"] = () => ({
      ok: true,
      bookmarks: [{ title: "House manual", link: "https://example.com/manual", channel_id: MINE }, { title: "SECRET", link: "x", channel_id: OTHER }],
    });
    const pins = await svc.listPins({});
    const marks = await svc.listBookmarks({});
    expect(pins).toContain("Wifi: GuestNet");
    expect(pins).toContain("rules.pdf (F0PINNED01)");
    expect(pins + marks).not.toContain("SECRET");
    expect(marks).toContain("House manual — https://example.com/manual");
    expect(slack.callsTo("pins.list")[0]!.params.channel).toBe(MINE);
    expect(slack.callsTo("bookmarks.list")[0]!.params.channel_id).toBe(MINE);
  });
});

describe("reactions", () => {
  it("refuse messages outside the client's channel without reacting", async () => {
    const { svc, slack } = await makeService();
    await expect(svc.addReaction({ permalink: link(OTHER), emoji: "eyes" })).rejects.toThrow(/not in your channel/);
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [] });
    slack.handlers["conversations.replies"] = () => ({ ok: false, error: "thread_not_found" });
    await expect(svc.addReaction({ ts: TS, emoji: "eyes" })).rejects.toThrow(/No message with that ts/);
    expect(slack.callsTo("reactions.add")).toHaveLength(0);
  });

  it("add then remove; others' reactions can't be removed", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts: TS }] });
    slack.handlers["reactions.add"] = () => ({ ok: true });
    slack.handlers["reactions.remove"] = () => ({ ok: true });
    await expect(svc.removeReaction({ ts: TS, emoji: "eyes" })).rejects.toThrow(/only remove reactions/);
    await svc.addReaction({ permalink: link(MINE), emoji: ":white_check_mark:" });
    expect(slack.callsTo("reactions.add")[0]!.params).toMatchObject({ channel: MINE, timestamp: TS, name: "white_check_mark" });
    await svc.removeReaction({ ts: TS, emoji: "white_check_mark" });
    expect(slack.callsTo("reactions.remove")).toHaveLength(1);
    await expect(svc.removeReaction({ ts: TS, emoji: "white_check_mark" })).rejects.toBeInstanceOf(GuardError);
  });

  it("emoji names are validated", () => {
    expect(emojiName(":+1:")).toBe("+1");
    expect(emojiName("thumbsup::skin-tone-3")).toBe("thumbsup::skin-tone-3");
    expect(() => emojiName("<script>")).toThrow(GuardError);
  });
});

describe("scheduled messages", () => {
  it("schedule, list, cancel; only the client's own; times are checked", async () => {
    const { svc, slack, store, client } = await makeService();
    slack.handlers["chat.scheduleMessage"] = (p) => ({ ok: true, scheduled_message_id: "Q0SCHED001", post_at: Number(p.post_at) });
    slack.handlers["chat.scheduledMessages.list"] = () => ({
      ok: true,
      scheduled_messages: [
        { id: "Q0SCHED001", channel_id: MINE, post_at: NOW + 3600, text: "*Pat's Claude:* reminder" },
        { id: "Q0NOTMINE1", channel_id: MINE, post_at: NOW + 3600, text: "staff's own scheduled post" },
      ],
    });
    slack.handlers["chat.deleteScheduledMessage"] = () => ({ ok: true });

    await expect(svc.scheduleMessage({ text: "x", post_at: "1h" })).rejects.toThrow(/future/); // "1h" means 1h ago
    await expect(svc.scheduleMessage({ text: "x", post_at: String(NOW + 200 * 86400) })).rejects.toThrow(/120 days/);
    const out = await svc.scheduleMessage({ text: "reminder", post_at: String(NOW + 3600) });
    expect(out).toContain("Q0SCHED001");
    expect(slack.callsTo("chat.scheduleMessage")[0]!.params).toMatchObject({ channel: MINE, markdown_text: "**Pat's Claude:** reminder" });

    const list = await svc.listScheduledMessages({});
    expect(list).toContain("Q0SCHED001");
    expect(list).not.toContain("staff's own");

    await expect(svc.deleteScheduledMessage({ scheduled_message_id: "Q0NOTMINE1" })).rejects.toThrow(/only change scheduled/);
    await svc.deleteScheduledMessage({ scheduled_message_id: "Q0SCHED001" });
    expect(slack.callsTo("chat.deleteScheduledMessage")[0]!.params).toMatchObject({ channel: MINE, scheduled_message_id: "Q0SCHED001" });
    expect(await store.listPosted(client.id, MINE, "scheduled")).toEqual([]);
  });

  it("listing forgets messages that were already sent", async () => {
    const { svc, store, client, slack } = await makeService();
    await store.recordPosted(client.id, MINE, "scheduled", `Q0SENT0001@${NOW - 3600}`);
    slack.handlers["chat.scheduledMessages.list"] = () => ({ ok: true, scheduled_messages: [] });
    expect(await svc.listScheduledMessages({})).toContain("No scheduled messages");
    expect(await store.listPosted(client.id, MINE, "scheduled")).toEqual([]);
  });
});

describe("review fixes for the new tools", () => {
  it("never claims a reaction the app already had (e.g. added for another guest)", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts: TS }] });
    slack.handlers["reactions.add"] = () => ({ ok: false, error: "already_reacted" });
    slack.handlers["reactions.remove"] = () => ({ ok: true });
    expect(await svc.addReaction({ ts: TS, emoji: "eyes" })).toContain("not added by you");
    await expect(svc.removeReaction({ ts: TS, emoji: "eyes" })).rejects.toThrow(/only remove reactions/);
    expect(slack.callsTo("reactions.remove")).toHaveLength(0);
  });

  it("recent_activity returns what it read when Slack rate-limits it", async () => {
    const { store, client } = await makeService();
    const { FakeSlack, fakeMedia } = await import("./helpers.ts");
    const { ClientService } = await import("../src/service.ts");
    const { Directory } = await import("../src/people.ts");
    const { ThreadCache } = await import("../src/threads.ts");
    const slack = new FakeSlack();
    let n = 0;
    slack.handlers["conversations.history"] = () =>
      ++n === 1
        ? { ok: true, messages: [{ ts: `${NOW - 60}.000001`, user: "USTAFF1", text: "just now" }], response_metadata: { next_cursor: "c2" } }
        : { ok: false, error: "ratelimited" };
    const svc = new ClientService(client, { slack: slack.api(), store, directory: new Directory(), threads: new ThreadCache(), media: fakeMedia });
    const out = await svc.recentActivity({});
    expect(out).toContain("just now");
    expect(out).toContain("CUT OFF");
  });

  it("recent_activity stops at the call cap", async () => {
    const { store, client } = await makeService();
    const { FakeSlack, fakeMedia } = await import("./helpers.ts");
    const { ClientService } = await import("../src/service.ts");
    const { Directory } = await import("../src/people.ts");
    const { ThreadCache } = await import("../src/threads.ts");
    const slack = new FakeSlack();
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [], response_metadata: { next_cursor: "more" } });
    const svc = new ClientService(client, { slack: slack.api(), store, directory: new Directory(), threads: new ThreadCache(), media: fakeMedia, limits: { searchMaxCalls: 5 } });
    expect(await svc.recentActivity({})).toContain("CUT OFF");
    expect(slack.callsTo("conversations.history").length).toBeLessThanOrEqual(5);
  });

  it("a just-scheduled message Slack doesn't list yet stays cancellable", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["chat.scheduleMessage"] = (p) => ({ ok: true, scheduled_message_id: "Q0FRESH001", post_at: Number(p.post_at) });
    slack.handlers["chat.scheduledMessages.list"] = () => ({ ok: true, scheduled_messages: [] });
    slack.handlers["chat.deleteScheduledMessage"] = () => ({ ok: true });
    await svc.scheduleMessage({ text: "later", post_at: String(NOW + 3600) });
    await svc.listScheduledMessages({});
    await expect(svc.deleteScheduledMessage({ scheduled_message_id: "Q0FRESH001" })).resolves.toContain("Cancelled");
  });
});

describe("scan rate limits", () => {
  it("my_mentions and search return partial results when history reading is rate-limited", async () => {
    const { svc, slack } = await makeService();
    let n = 0;
    slack.handlers["conversations.history"] = () =>
      ++n % 2 === 1
        ? { ok: true, messages: [{ ts: `${NOW - 60}.000001`, user: "USTAFF1", text: "hi <@U0PATDOE01> pool" }], response_metadata: { next_cursor: "c2" } }
        : { ok: false, error: "ratelimited" };
    const mentions = await svc.myMentions({});
    expect(mentions).toContain("1 mention of Pat Doe");
    expect(mentions).toContain("CUT OFF: Slack rate limit while reading channel history");
    const search = await svc.searchMessages({ query: "pool" });
    expect(search).toContain("1 match");
    expect(search).toContain("CUT OFF");
  });
});
