import { describe, expect, it } from "vitest";
import { authenticate, extractKey, generateKey, hashKey } from "../src/auth.ts";
import { PAT_KEY, BOB_KEY, makeStore, OFF_KEY } from "./helpers.ts";

describe("extractKey", () => {
  it("reads the key from the path", () => {
    expect(extractKey(`/mcp/${PAT_KEY}`, undefined)).toBe(PAT_KEY);
    expect(extractKey(`/mcp/${PAT_KEY}/`, undefined)).toBe(PAT_KEY);
  });
  it("reads the key from a Bearer header", () => {
    expect(extractKey("/mcp", `Bearer ${PAT_KEY}`)).toBe(PAT_KEY);
    expect(extractKey("/mcp", `bearer ${PAT_KEY}`)).toBe(PAT_KEY);
  });
  it("rejects conflicting credentials and Bearer auth on extra paths", () => {
    expect(extractKey(`/mcp/${PAT_KEY}`, `Bearer ${BOB_KEY}`)).toBeNull();
    expect(extractKey(`/mcp/${PAT_KEY}`, `Bearer ${PAT_KEY}`)).toBe(PAT_KEY);
    expect(extractKey(`/mcp/${PAT_KEY}`, "Basic other")).toBeNull();
    for (const path of ["/mcp/", "/mcp/short", "/mcp/a/b", "/other"]) {
      expect(extractKey(path, `Bearer ${PAT_KEY}`)).toBeNull();
    }
  });
  it("rejects missing or malformed keys", () => {
    expect(extractKey("/mcp", undefined)).toBeNull();
    expect(extractKey("/mcp/short", undefined)).toBeNull();
    expect(extractKey("/mcp/" + "a".repeat(30) + "/extra", undefined)).toBeNull();
    expect(extractKey("/mcp", "Basic abcdefghijklmnopqrstuvwxyz")).toBeNull();
    expect(extractKey("/mcp/%E0%A4%A", undefined)).toBeNull();
  });
});

describe("keys", () => {
  it("generates 32-byte url-safe keys that hash to sha256 hex", () => {
    const k = generateKey();
    expect(Buffer.from(k, "base64url")).toHaveLength(32);
    expect(extractKey(`/mcp/${k}`, undefined)).toBe(k);
    expect(hashKey(k)).toMatch(/^[0-9a-f]{64}$/);
    expect(generateKey()).not.toBe(k);
  });
});

describe("authenticate (key lookup)", () => {
  it("finds the client and its channels by key hash", async () => {
    const r = await authenticate(await makeStore(), `/mcp/${PAT_KEY}`, undefined);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.client.id).toBe("p001");
      expect(r.client.channels).toEqual([{ id: "C0PAT0001", name: "p001-lakeview" }]);
    }
  });
  it("denies clients without an assigned Slack member or channel", async () => {
    const store = await makeStore();
    const client = (await store.findClientByKeyHash(hashKey(PAT_KEY)))!;
    for (const patch of [{ clientUserId: null }, { channels: [] }]) {
      store.findClientByKeyHash = async () => ({ ...client, ...patch });
      expect(await authenticate(store, "/mcp", `Bearer ${PAT_KEY}`)).toMatchObject({ ok: false, status: 401 });
    }
  });
  it("returns 401 for unknown keys", async () => {
    const r = await authenticate(await makeStore(), `/mcp/${generateKey()}`, undefined);
    expect(r).toMatchObject({ ok: false, status: 401 });
  });
  it("returns 401 for disabled clients", async () => {
    const r = await authenticate(await makeStore(), "/mcp", `Bearer ${OFF_KEY}`);
    expect(r).toMatchObject({ ok: false, status: 401 });
  });
  it("returns 401 when no key is given", async () => {
    expect(await authenticate(await makeStore(), "/mcp", undefined)).toMatchObject({ ok: false, status: 401 });
  });
});
