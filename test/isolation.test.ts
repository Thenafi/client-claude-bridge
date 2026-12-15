import { describe, expect, it } from "vitest";
import { hashKey } from "../src/auth.ts";
import { Directory } from "../src/people.ts";
import { ClientService } from "../src/service.ts";
import { ThreadCache } from "../src/threads.ts";
import { BOB_KEY, fakeMedia, FakeSlack, makeService, makeStore } from "./helpers.ts";

const MINE = "C0PAT0001";
const NOW = Math.floor(Date.now() / 1000);
const TS = `${NOW - 100}.000100`;
const REPLY = `${NOW - 50}.000200`;
const FILE = "F0FILE0001";
const FILE_TS = `${NOW - 20}.000400`;

/** A channel whose messages quote other channels, and a Slack that would happily answer for any channel. */
function channelWithLeaks(slack: FakeSlack) {
  const message = {
    ts: TS, user: "USTAFF1", text: "see this", reply_count: 1, latest_reply: REPLY,
    attachments: [
      { is_msg_unfurl: true, channel_id: "C0SECRET01", text: "SECRET from internal channel", from_url: "https://example.slack.com/archives/C0SECRET01/p1" },
      { is_share: true, channel_id: "C0SECRET02", text: "SECRET forwarded" },
      { is_msg_unfurl: true, channel_id: MINE, text: "quote from my own channel" },
      { title: "Plain link preview", text: "public page" },
    ],
  };
  slack.handlers["conversations.history"] = (p) => ({ ok: true, messages: p.oldest === FILE_TS
    ? [{ ts: FILE_TS, bot_id: "BAPP", files: [{ id: FILE }] }]
    : [message] });
  slack.handlers["conversations.replies"] = (p) => ({ ok: true, messages: [message, { ts: REPLY, thread_ts: p.ts, user: "USTAFF1", text: "reply" }] });
  slack.handlers["conversations.members"] = () => ({ ok: true, members: ["USTAFF1"] });
  slack.handlers["files.list"] = () => ({ ok: true, files: [
    { id: FILE, name: "visible-file", created: NOW, groups: [MINE] },
    { id: "F0OTHER01", name: "SECRET", created: NOW, groups: ["C0OTHER01"] },
    { id: "F0OTHER02", name: "SECRET", created: NOW },
  ], paging: { pages: 1 } });
  slack.handlers["files.info"] = () => ({ ok: true, file: { id: FILE, name: "a.txt", mimetype: "text/plain", filetype: "text", size: 1, created: NOW, url_private: "https://files.slack.com/a.txt", shares: { private: { [MINE]: [{ ts: FILE_TS }] } } } });
  slack.files["https://files.slack.com/a.txt"] = { body: "x", type: "text/plain" };
  slack.handlers["chat.postMessage"] = () => ({ ok: true, ts: `${NOW}.000300` });
  slack.handlers["chat.update"] = () => ({ ok: true });
  slack.handlers["chat.delete"] = () => ({ ok: true });
  slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/u", file_id: FILE });
  slack.handlers["files.completeUploadExternal"] = () => ({ ok: true });
  slack.handlers["pins.list"] = () => ({ ok: true, items: [
    { type: "message", channel: MINE, message },
    { type: "message", message: { ts: TS, text: "SECRET" } },
    { type: "file", channel: MINE, file: { name: "SECRET", groups: ["C0OTHER01"] } },
  ] });
  slack.handlers["bookmarks.list"] = () => ({ ok: true, bookmarks: [{ title: "SECRET" }] });
  slack.handlers["reactions.add"] = () => ({ ok: true });
  slack.handlers["reactions.remove"] = () => ({ ok: true });
  slack.handlers["chat.scheduleMessage"] = () => ({ ok: true, scheduled_message_id: "Q0SCHED001", post_at: NOW + 3600 });
  slack.handlers["chat.scheduledMessages.list"] = () => ({ ok: true, scheduled_messages: [{ id: "Q0SCHED001", channel_id: MINE, post_at: NOW + 3600, text: "x" }] });
  slack.handlers["chat.deleteScheduledMessage"] = () => ({ ok: true });
}

describe("channel isolation audit", () => {
  it("every tool only ever asks Slack about the client's own channel, and quoted content from other channels is hidden", async () => {
    const { svc, slack } = await makeService();
    channelWithLeaks(slack);
    const link = `https://example.slack.com/archives/${MINE}/p${TS.replace(".", "")}`;
    const outputs = [
      await svc.readMessages({}),
      await svc.readThread({ thread_ts: TS }),
      await svc.readThread({ permalink: link }),
      await svc.getMessage({ permalink: link }),
      await svc.searchMessages({ query: "secret" }),
      await svc.searchMessages({ query: "see" }),
      await svc.listFiles({}),
      JSON.stringify(await svc.readFile({ file_id: FILE })),
      await svc.listMembers({}),
      await svc.sendMessage({ text: "hi", thread_ts: TS }),
      await svc.editMessage({ ts: `${NOW}.000300`, text: "hi2" }),
      await svc.deleteMessage({ ts: `${NOW}.000300` }),
      await svc.uploadFile({ filename: "x.txt", text_content: "x" }),
      await svc.deleteFile({ file_id: FILE }),
      await svc.recentActivity({ since: "1d" }),
      await svc.myMentions({}),
      await svc.listPins({}),
      await svc.listBookmarks({}),
      await svc.addReaction({ ts: TS, emoji: "eyes" }),
      await svc.removeReaction({ ts: TS, emoji: "eyes" }),
      await svc.scheduleMessage({ text: "later", post_at: String(NOW + 3600) }),
      await svc.listScheduledMessages({}),
      await svc.deleteScheduledMessage({ scheduled_message_id: "Q0SCHED001" }),
    ].join("\n");

    // 1. Every Slack call that names a channel names this client's channel.
    const channelParams = slack.calls.flatMap((c) => [c.params.channel, c.params.channel_id].filter(Boolean));
    expect(channelParams.length).toBeGreaterThan(10);
    expect(new Set(channelParams)).toEqual(new Set([MINE]));
    // 2. Only these Slack methods are used, none of which can list or read other conversations.
    const methods = new Set(slack.calls.map((c) => c.method));
    for (const m of methods) {
      expect([
        "auth.test", "conversations.history", "conversations.replies", "conversations.members", "users.info", "bots.info",
        "files.list", "files.info", "files.getUploadURLExternal", "files.completeUploadExternal",
        "chat.postMessage", "chat.update", "chat.delete", "pins.list", "bookmarks.list", "reactions.add",
        "reactions.remove", "chat.scheduleMessage", "chat.scheduledMessages.list", "chat.deleteScheduledMessage",
      ]).toContain(m);
    }
    // 3. Content quoted from other channels never comes out, and search can't match on it.
    expect(outputs).not.toContain("SECRET");
    expect(outputs).toContain("visible-file");
    expect(outputs).toContain("a.txt");
    expect(slack.callsTo("files.delete")).toHaveLength(0);
    expect(outputs.split("2 shared messages from another channel hidden").length).toBeGreaterThan(5);
    expect(outputs).toContain("quote from my own channel");
    expect(outputs).toContain("Plain link preview");
    expect(outputs).toMatch(/0 matches/);
  });

  it("a multi-channel client is limited to its own channels as well", async () => {
    const store = await makeStore();
    const slack = new FakeSlack();
    channelWithLeaks(slack);
    const client = (await store.findClientByKeyHash(hashKey(BOB_KEY)))!;
    const svc = new ClientService(client, { slack: slack.api(), store, directory: new Directory(), threads: new ThreadCache(), media: fakeMedia });
    await svc.readMessages({ channel: "b001-cabin" });
    await svc.readMessages({ channel: "b001-lakehouse" });
    await expect(svc.readMessages({ channel: "p001-lakeview" })).rejects.toThrow(/Unknown channel/);
    expect(new Set(slack.calls.map((c) => c.params.channel).filter(Boolean))).toEqual(new Set(["C0BOB0001", "C0BOB0002"]));
  });
});
