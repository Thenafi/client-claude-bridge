import { describe, expect, it } from "vitest";
import { collectUserIds, visibleText, type SlackMessage } from "../src/format.ts";
import { makeService } from "./helpers.ts";

const ts = `${Math.floor(Date.now() / 1000) - 60}.123456`;
const channel = "C0PAT0001";
const other = "C0OTHER01";
const url = (id: string) => `https://example.slack.com/archives/${id}/p1734260000123456`;

describe("message visibility", () => {
  const message: SlackMessage = {
    ts, text: "",
    blocks: [
      { type: "markdown", text: "**Renovations** <@USTAFF1>" },
      { type: "rich_text", elements: [
        { type: "rich_text_list", elements: [
          { type: "rich_text_section", elements: [
            { type: "text", text: "Window for " },
            { type: "user", user_id: "U0PATDOE01" },
            { type: "text", text: " at " },
            { type: "link", text: "entry", url: "https://example.com" },
          ] },
        ] },
      ] },
    ],
  };

  it("reads, indexes and finds mentions using the same Markdown and rich-text fallback", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [message] });
    for (const result of [
      await svc.readMessages({}),
      await svc.searchMessages({ query: "renovations window @sam" }),
      await svc.myMentions({}),
      await svc.recentActivity({}),
    ]) {
      expect(result).toContain("**Renovations** @Sam");
      expect(result).toContain("Window for @Pat Doe at entry (https://example.com)");
    }
  });

  it("does not duplicate fallback text or index hidden attachment blocks", () => {
    const m = { ...message, text: "Primary", attachments: [
      { is_share: true, blocks: message.blocks },
      { from_url: url(other), blocks: message.blocks },
      { from_url: url(channel), channel_id: other, text: "hidden" },
      { from_url: url(other), channel_id: channel, text: "hidden" },
      { from_url: url(channel) + "?cid=" + other, text: "hidden" },
      { original_url: "https://app.slack.com/client/T1/" + other + "/thread/" + other + "-" + ts, text: "hidden" },
      { title_link: url(other), text: "hidden" },
      { from_url: url(channel), blocks: [{ type: "markdown", text: "Local quote" }] },
      { from_url: "https://example.com", text: "Ordinary preview" },
    ] };
    const allowed = new Set([channel]);
    expect(visibleText(m, allowed)).toBe("Primary\n> Local quote\n> Ordinary preview");
    expect(collectUserIds([m], allowed).size).toBe(0);
    expect(visibleText(m, allowed, true)).toContain("[7 shared messages from another channel hidden]");
  });

  it("hides URL-only foreign attachments from search, mentions and profile lookups", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.history"] = () => ({
      ok: true,
      messages: [{ ts, text: "Visible", attachments: [{ from_url: url(other), blocks: message.blocks }] }],
    });
    expect(await svc.searchMessages({ query: "renovations" })).toContain("0 matches");
    expect(await svc.myMentions({})).toContain("0 mentions");
    expect(await svc.readMessages({})).not.toContain("Renovations");
    expect(slack.callsTo("users.info")).toHaveLength(0);
  });

  it("omits conflicting file details from reads, searches and pins", async () => {
    const { svc, slack } = await makeService();
    const files = [
      { id: "F0COMPACT", name: "welcome.txt" },
      { id: "F0VISIBLE", name: "local.txt", groups: [channel] },
      { id: "F0OUTSIDE", title: "unrelated.txt", shares: { private: { [other]: [{}] } } },
      { id: "F0DELETED", name: "gone.txt", mode: "tombstone" },
      { id: "F0PENDING", name: "pending.txt", file_access: "check_file_info" },
    ];
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts, files }] });
    slack.handlers["pins.list"] = () => ({ ok: true, items: files.map((file) => ({ type: "file", channel, file })) });
    for (const result of [await svc.readMessages({}), await svc.listPins({}), await svc.searchMessages({ query: "welcome" })]) {
      expect(result).toContain("welcome.txt");
      expect(result).toContain("local.txt");
      expect(result).not.toMatch(/unrelated|gone|pending|F0OUTSIDE|F0DELETED|F0PENDING/);
    }
    expect(await svc.searchMessages({ query: "unrelated" })).toContain("0 matches");
  });

  it("renders a block-only scheduled preview", async () => {
    const { svc, slack, store, client } = await makeService();
    const postAt = Math.floor(Date.now() / 1000) + 600;
    await store.recordPosted(client.id, channel, "scheduled", `Q0PREVIEW1@${postAt}`);
    slack.handlers["chat.scheduledMessages.list"] = () => ({
      ok: true,
      scheduled_messages: [{ ...message, id: "Q0PREVIEW1", channel_id: channel, post_at: postAt }],
    });
    const out = await svc.listScheduledMessages({});
    expect(out).toContain("Renovations");
    expect(out).toContain("Window for");
  });
});

describe("member and app attribution", () => {
  it("only enriches known channel members, excluding failed and deleted profiles", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.members"] = () => ({ ok: true, members: ["UBROKEN", "UDELETED", "USTAFF1"] });
    const original = slack.handlers["users.info"]!;
    slack.handlers["users.info"] = (p) => p.user === "UBROKEN" ? { ok: false, error: "user_not_found" }
      : p.user === "UDELETED" ? { ok: true, user: { id: "UDELETED", name: "Deleted", deleted: true } }
      : original(p);
    slack.handlers["conversations.history"] = () => ({
      ok: true,
      messages: [{ ts, user: "UBROKEN", text: "<@UBROKEN> <@UDELETED> <@UOTHER|Outside> <@USTAFF1>" }],
    });
    expect(await svc.readMessages({})).toContain("User [unknown]\n@unknown @unknown @unknown @Sam");
    const list = await svc.listMembers({});
    expect(list).toContain("Team (1):\nSam");
    expect(list).toContain("Unknown role (1)");
    expect(slack.callsTo("users.info").map((c) => c.params.user)).not.toContain("UOTHER");
  });

  it("does not enrich authors or mentions if membership cannot be verified", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.members"] = () => ({ ok: false, error: "ratelimited" });
    slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts, user: "USTAFF1", text: "<@USTAFF1>" }] });
    expect(await svc.readMessages({})).toContain("User [unknown]\n@unknown");
    expect(slack.callsTo("users.info")).toHaveLength(0);
  });

  it("does not claim app posts when Slack identity is unavailable", async () => {
    const { svc, slack, store, client } = await makeService();
    await store.recordPosted(client.id, channel, "message", ts);
    slack.handlers["auth.test"] = () => ({ ok: false, error: "ratelimited" });
    slack.handlers["conversations.history"] = () => ({
      ok: true,
      messages: [{ ts, bot_id: "BAPP", username: client.postAsName, text: "Hello" }],
    });
    const out = await svc.readMessages({});
    expect(out).toContain("Pat's Claude [bot]\nHello");
    expect(out).not.toContain("/archives/");
  });
});
