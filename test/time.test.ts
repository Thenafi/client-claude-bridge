import { describe, expect, it } from "vitest";
import { isoInTz, parseTimeInput } from "../src/time.ts";

describe("time", () => {
  it("formats ISO 8601 in the client's zone", () => {
    expect(isoInTz("1734260000.123456", "America/New_York")).toBe("2024-12-15T05:53:20-05:00");
    expect(isoInTz(1720000000, "America/New_York")).toBe("2024-07-03T05:46:40-04:00");
    expect(isoInTz(1734260000, "UTC")).toBe("2024-12-15T10:53:20+00:00");
  });
  it("parses relative, local and ISO inputs", () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    expect(parseTimeInput("1d", "UTC", now)).toBe(now / 1000 - 86400);
    expect(parseTimeInput("2026-12-01", "America/New_York", now)).toBe(Date.UTC(2026, 11, 1, 5) / 1000);
    expect(parseTimeInput("2026-12-01T09:00:00Z", "America/New_York", now)).toBe(Date.UTC(2026, 11, 1, 9) / 1000);
    expect(parseTimeInput("today", "America/New_York", now)).toBe(Date.UTC(2026, 11, 15, 5) / 1000);
    expect(() => parseTimeInput("last tuesday", "UTC", now)).toThrow(/Can't read the time/);
  });

  it.each([
    "2027-02-29", "2027-04-31T11:00Z", "2027-02-29 09:30:00-0500",
    "2027-05-01 24:00", "2027-05-10 12:60", "2027-05-01T12:34:56+24:00", "2027-13-01",
    "12/31/2027", "private value", "9".repeat(400) + "d",
  ])("rejects invalid dates and ambiguous formats without echoing them (%#)", (input) => {
    expect(() => parseTimeInput(input, "UTC")).toThrow(/Can't read the time/);
    expect(() => parseTimeInput(input, "UTC")).not.toThrow(input);
  });

  it("accepts a leap day and truncates fractional seconds consistently", () => {
    expect(parseTimeInput("2028-02-29T12:20:33.999Z", "UTC")).toBe(Date.UTC(2028, 1, 29, 12, 20, 33) / 1000);
    expect(parseTimeInput("2028-02-29 12:20:33.999", "Asia/Kathmandu")).toBe(Date.UTC(2028, 1, 29, 6, 35, 33) / 1000);
  });

  it("rejects skipped and repeated local times and respects explicit offsets", () => {
    const zone = "America/New_York";
    expect(() => parseTimeInput("2027-03-14 02:30", zone)).toThrow(/does not exist/);
    expect(() => parseTimeInput("2027-11-07 01:30", zone)).toThrow(/explicit UTC offset/);
    expect(parseTimeInput("2027-11-07T01:30-04:00", zone)).toBe(Date.UTC(2027, 10, 7, 5, 30) / 1000);
    expect(parseTimeInput("2027-11-07T01:30-0500", zone)).toBe(Date.UTC(2027, 10, 7, 6, 30) / 1000);
    expect(parseTimeInput("2027-03-14 03:30", zone)).toBe(Date.UTC(2027, 2, 14, 7, 30) / 1000);
  });

  it("subtracts a calendar day across both daylight-saving transitions", () => {
    const zone = "America/New_York";
    expect(parseTimeInput("yesterday", zone, Date.UTC(2027, 2, 15, 17))).toBe(Date.UTC(2027, 2, 14, 5) / 1000);
    expect(parseTimeInput("yesterday", zone, Date.UTC(2027, 10, 8, 17))).toBe(Date.UTC(2027, 10, 7, 4) / 1000);
  });
});
