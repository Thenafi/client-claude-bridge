import { describe, expect, it } from "vitest";
import { GuardError, mentionize } from "../src/service.ts";
import { makeService } from "./helpers.ts";

const ts = "1734260000.123456";
const postAt = () => String(Math.floor(Date.now() / 1000) + 600);
const sam = { id: "USTAFF1", name: "Sam", title: "", isBot: false, isGuest: false, deleted: false };

describe("outgoing Markdown", () => {
  it("converts unique prose mentions, preserving nested links, reference links, code and URL paths", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["chat.postMessage"] = () => ({ ok: true, ts });
    const literal = [
      "`@Sam` [**@Sam**](https://example.com/a(b)/@Sam) ![@Sam](https://example.com/@Sam)",
      "https://example.com/@Sam <https://example.com/@here> www.example.com/@Sam sam@example.com",
      "https://example.com/*folder*/@Sam",
      "[@Sam][person] [email](mailto:sam@example.com)",
      "",
      "[person]: https://example.com/@Sam",
      "",
      "~~~txt",
      "@Sam",
      "~~~",
    ].join("\n");
    await svc.sendMessage({ text: "**@Sam**\n" + literal });
    expect(slack.callsTo("chat.postMessage")[0]!.params.markdown_text).toBe("**<@USTAFF1>**\n" + literal);
  });

  it("only turns unambiguous, live members into mentions", () => {
    expect(mentionize("@Sam", [sam, { ...sam, id: "U2", deleted: true }])).toBe("<@USTAFF1>");
    expect(mentionize("@Sam", [{ ...sam, unknown: true }])).toBe("@Sam");
    expect(() => mentionize("@Sam", [sam, { ...sam, id: "U2", unknown: true }])).toThrow(/verify all member names/);
    expect(mentionize("@Samé \\@Sam ＠Sam user@Sam @sAm", [sam])).toBe("@Samé \\@Sam ＠Sam user@Sam <@USTAFF1>");
  });

  it("rejects duplicate names before posting or requesting an upload", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["conversations.members"] = () => ({ ok: true, members: ["U1", "U2"] });
    slack.handlers["users.info"] = (p) => ({ ok: true, user: { id: p.user, profile: { display_name: p.user === "U1" ? "Sam" : "SAM" } } });
    await expect(svc.sendMessage({ text: "Hi @Sam" })).rejects.toThrow(/unique display name/);
    await expect(svc.uploadFile({ filename: "a.txt", text_content: "x", comment: "Hi @Sam" })).rejects.toThrow(/unique display name/);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(0);
    expect(slack.callsTo("files.getUploadURLExternal")).toHaveLength(0);
  });

  it("uses the same prose policy for uploads, escaping mrkdwn special characters", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/file", file_id: "F0123ABC" });
    slack.handlers["files.completeUploadExternal"] = () => ({ ok: true });
    await svc.uploadFile({ filename: "a.txt", text_content: "hello", comment: "@Sam & <x> `@Sam` [@Sam](https://example.com/@Sam)" });
    expect(slack.callsTo("files.completeUploadExternal")[0]!.params.initial_comment)
      .toBe("*Pat's Claude:* <@USTAFF1> &amp; &lt;x&gt; `@Sam` [@Sam](https://example.com/@Sam)");
  });

  it("defuses direct user, group, date and channel controls without generating new mentions", () => {
    const controls = "<@USTAFF1> <!subteam^S123> <!date^100^{date}|now> <#CABC> <!channel> @here @channel @everyone";
    const result = mentionize(controls, [sam]);
    expect(result).not.toMatch(/<[!#@]|@(here|channel|everyone)/);
    expect(result.replaceAll("\u200b", "")).toBe(controls);
    expect(mentionize("[<@USTAFF1>](https://example.com/@Sam)", [sam])).toBe("[<\u200b@USTAFF1>](https://example.com/@Sam)");
    expect(mentionize("[@here](https://example.com/@here)", [sam])).toBe("[@\u200bhere](https://example.com/@here)");
    expect(() => mentionize("&lt;@UOTHER&gt;", [sam])).toThrow(GuardError);
    expect(() => mentionize("@here &lt;@UOTHER&gt;", [sam])).toThrow(GuardError);
  });

  it.each(["[app](slack://channel)", "<slack://user>", "slack://open", "[x](javascript:alert(1))", "![x](data:text/plain,abc)", "[![image](slack://app)](https://example.com)"])(
    "rejects unsupported links (%#)", (value) => expect(() => mentionize(value, [sam])).toThrow(/Unsupported link/),
  );

  it("checks the transformed length before send, edit, schedule and upload", async () => {
    const { svc, slack, client, store } = await makeService();
    const expanded = "x".repeat(11_995) + " @Sam";
    await store.recordPosted(client.id, client.channels[0]!.id, "message", ts);
    await expect(svc.sendMessage({ text: expanded })).rejects.toThrow(/Shorten it by at least 6 characters/);
    await expect(svc.editMessage({ ts, text: expanded })).rejects.toThrow(/12,000/);
    await expect(svc.scheduleMessage({ post_at: postAt(), text: "x".repeat(12_000) })).rejects.toThrow(/Shorten it by at least 18/);
    await expect(svc.uploadFile({ filename: "a.txt", text_content: "x", comment: "x".repeat(12_000) })).rejects.toThrow(/12,000/);
    for (const method of ["chat.postMessage", "chat.update", "chat.scheduleMessage", "files.getUploadURLExternal"]) {
      expect(slack.callsTo(method)).toHaveLength(0);
    }
    expect(svc.checkedMarkdown("x".repeat(12_000))).toHaveLength(12_000);
  });
});
