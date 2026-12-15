import { describe, expect, it } from "vitest";
import { buildPermalink, parsePermalink, tsFromP } from "../src/permalink.ts";

describe("parsePermalink", () => {
  it("parses the /p<ts> form", () => {
    expect(parsePermalink("https://example.slack.com/archives/C0EXAMPLE1/p1734260000123456")).toEqual({
      channelId: "C0EXAMPLE1", ts: "1734260000.123456", threadTs: null,
    });
  });

  it("parses the ?thread_ts= form for replies", () => {
    expect(
      parsePermalink("https://example.slack.com/archives/C0EXAMPLE1/p1734260000123456?thread_ts=1734250000.000100&cid=C0EXAMPLE1"),
    ).toEqual({ channelId: "C0EXAMPLE1", ts: "1734260000.123456", threadTs: "1734250000.000100" });
  });

  it("parses app.slack.com thread links", () => {
    expect(parsePermalink("https://app.slack.com/client/T0EXAMPLE1/C0EXAMPLE1/thread/C0EXAMPLE1-1734250000.000100")).toEqual({
      channelId: "C0EXAMPLE1", ts: "1734250000.000100", threadTs: "1734250000.000100",
    });
  });

  it("trims whitespace", () => {
    expect(parsePermalink("  https://example.slack.com/archives/C1234567/p1734260000123456 \n")?.ts).toBe("1734260000.123456");
  });

  it.each([
    "http://example.slack.com/archives/C0EXAMPLE1/p1734260000123456",
    "https://evil.example/archives/C0EXAMPLE1/p1734260000123456",
    "https://slack.com.evil.example/archives/C0EXAMPLE1/p1734260000123456",
    "https://example.slack.com/archives/C0EXAMPLE1/p17342600001234",
    "https://example.slack.com/archives/C0EXAMPLE1/p1734260000123456?thread_ts=abc",
    "https://example.slack.com/archives/C0EXAMPLE1/p1734260000123456?cid=C999OTHER",
    "https://app.slack.com/client/T1/C0EXAMPLE1/thread/C999OTHER-1734250000.000100",
    "not a url",
    "1734260000.123456",
  ])("rejects %s", (bad) => {
    expect(parsePermalink(bad)).toBeNull();
  });

  it("round-trips with buildPermalink", () => {
    const top = buildPermalink("https://example.slack.com/", "C1234567", "1734260000.123456");
    expect(parsePermalink(top)).toEqual({ channelId: "C1234567", ts: "1734260000.123456", threadTs: null });
    const reply = buildPermalink("https://example.slack.com/", "C1234567", "1734260000.123456", "1734250000.000100");
    expect(parsePermalink(reply)?.threadTs).toBe("1734250000.000100");
  });

  it("tsFromP", () => {
    expect(tsFromP("p1734260000123456")).toBe("1734260000.123456");
    expect(tsFromP("p123")).toBeNull();
  });
});
