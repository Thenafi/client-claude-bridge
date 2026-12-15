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
});
