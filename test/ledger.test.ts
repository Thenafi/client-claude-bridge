import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LibsqlStore, openDatabase, type WriteIntent } from "../src/db.ts";
import { resolvePendingWrite } from "../src/ledger.ts";
import { applyMigrations } from "../src/migrations.ts";
import { Directory } from "../src/people.ts";
import { ClientService, emojiName } from "../src/service.ts";
import { ThreadCache } from "../src/threads.ts";
import { makeService } from "./helpers.ts";

const CH = "C0PAT0001";
const TS = "1734260000.000001";
const Q = "Q0SCHED001";
const FILE = "F0UPLOAD01";
const later = () => Math.floor(Date.now() / 1000) + 600;

describe("scheduled cancellation", () => {
  it("retains a failed cancellation through the last minute, then reconciles after delivery", async () => {
    const { svc, store, client, slack } = await makeService();
    const at = later() - 570;
    const raw = Q + "@" + at;
    await store.recordPosted(client.id, CH, "scheduled", raw);
    slack.handlers["chat.deleteScheduledMessage"] = () => ({ ok: false, error: "invalid_scheduled_message_id" });
    slack.handlers["chat.scheduledMessages.list"] = () => ({
      ok: true, scheduled_messages: [{ id: Q, post_at: at, channel_id: CH, text: "still pending" }],
    });
    await expect(svc.deleteScheduledMessage({ scheduled_message_id: Q })).rejects.toThrow(/failed.*may still.*60 seconds/i);
    expect(await svc.listScheduledMessages({})).toContain("still pending");
    slack.handlers["chat.scheduledMessages.list"] = () => ({ ok: true, scheduled_messages: [] });
    expect(await svc.listScheduledMessages({})).toContain("Delivery may still occur");
    expect(await store.listPosted(client.id, CH, "scheduled")).toEqual([raw]);
    const clock = vi.spyOn(Date, "now").mockReturnValue((at + 301) * 1000);
    try {
      await svc.listScheduledMessages({});
      expect(await store.listPosted(client.id, CH, "scheduled")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects overlong attributed messages and avoids reflecting invalid input", async () => {
    const { svc, slack } = await makeService();
    await expect(svc.scheduleMessage({ text: "a".repeat(12000), post_at: String(later()) })).rejects.toThrow();
    expect(slack.callsTo("chat.scheduleMessage")).toHaveLength(0);
    await expect(svc.deleteScheduledMessage({ scheduled_message_id: "private input" })).rejects.toThrow(/^Invalid scheduled message ID\.$/);
    expect(() => emojiName("private input")).toThrow(/^Invalid emoji name/);
  });
});

describe("accepted writes and uncertain outcomes", () => {
  it("does not dispatch without a durable intent", async () => {
    const { svc, store, slack } = await makeService();
    vi.spyOn(store, "beginWrite").mockRejectedValueOnce(new Error("database unavailable"));
    await expect(svc.sendMessage({ text: "hello" })).rejects.toThrow();
    expect(slack.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("keeps an accepted post manageable after a ledger or permalink failure", async () => {
    const { svc, store, client, slack } = await makeService();
    slack.handlers["chat.postMessage"] = () => ({ ok: true, ts: TS });
    slack.handlers["auth.test"] = () => ({ ok: false, error: "ratelimited" });
    vi.spyOn(store, "recordPosted").mockRejectedValueOnce(new Error("database unavailable"));
    const result = await svc.sendMessage({ text: "hello" });
    expect(result).toContain(TS);
    expect(result).toContain("Permalink unavailable");
    expect(result).toMatch(/do not retry/i);
    expect(await store.ownedMessageIds(client.id, CH, [TS])).toEqual([TS]);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(1);
  });

  it("returns the receipt and locks only the matching intent when a checkpoint fails", async () => {
    const { svc, store, client, slack } = await makeService();
    slack.handlers["chat.postMessage"] = () => ({ ok: true, ts: TS });
    const save = vi.spyOn(store, "acceptWrite").mockRejectedValue(new Error("cannot save receipt"));
    const result = await svc.sendMessage({ text: "first" });
    expect(result).toContain(TS);
    expect(result).toMatch(/do not retry/i);
    save.mockRestore();
    await expect(svc.sendMessage({ text: "first" })).rejects.toThrow(/pending/);
    expect(await store.listPosted(client.id, CH, "message")).toEqual([]);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(1);
    await expect(svc.sendMessage({ text: "second" })).resolves.toContain("Posted");
  });

  it.each(["internal_error", "http_503", "timeout", "missing receipt"])("does not replay %s", async (error) => {
    const { svc, slack } = await makeService();
    slack.handlers["chat.postMessage"] = () => {
      if (error === "timeout") throw new Error("connection lost");
      if (error === "missing receipt") return { ok: true };
      return { ok: false, error };
    };
    await expect(svc.sendMessage({ text: "hello" })).rejects.toThrow(/may have processed.*Do not retry/);
    await expect(svc.sendMessage({ text: "hello" })).rejects.toThrow(/pending/);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(1);
  });

  it("releases an intent only after a definitive rejection", async () => {
    const { svc, slack } = await makeService();
    slack.handlers["chat.postMessage"] = () => ({ ok: false, error: "not_in_channel" });
    await expect(svc.sendMessage({ text: "hello" })).rejects.toThrow(/not in this channel/);
    slack.handlers["chat.postMessage"] = () => ({ ok: true, ts: TS });
    await expect(svc.sendMessage({ text: "hello" })).resolves.toContain(TS);
  });

  it("checkpoints accepted uploads and schedules without replaying Slack", async () => {
    const { svc, store, client, slack } = await makeService();
    const at = later();
    slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/x", file_id: FILE });
    slack.handlers["files.completeUploadExternal"] = () => ({ ok: true });
    slack.handlers["chat.scheduleMessage"] = () => ({ ok: true, scheduled_message_id: Q, post_at: at });
    vi.spyOn(store, "recordPosted").mockRejectedValue(new Error("temporary failure"));
    const upload = await svc.uploadFile({ filename: "a.txt", text_content: "body" });
    const schedule = await svc.scheduleMessage({ post_at: String(at), text: "hello" });
    expect(upload).toContain(FILE);
    expect(schedule).toContain(Q);
    expect(upload).toMatch(/do not retry/i);
    expect(schedule).toMatch(/do not retry/i);
    expect(await store.listPosted(client.id, CH, "file")).toEqual([FILE]);
    expect(await store.listPosted(client.id, CH, "scheduled")).toEqual([Q + "@" + at]);
    expect(slack.callsTo("files.completeUploadExternal")).toHaveLength(1);
    expect(slack.callsTo("chat.scheduleMessage")).toHaveLength(1);
  });

  it("reserves uploads before staging bytes and never shares without checkpointing the file ID", async () => {
    const { svc, store, slack } = await makeService();
    const file = { filename: "draft.txt", text_content: "body" };
    slack.handlers["files.getUploadURLExternal"] = () => ({ ok: true, upload_url: "https://upload.example/x", file_id: FILE });
    vi.spyOn(store, "beginWrite").mockRejectedValueOnce(new Error("unavailable"));
    await expect(svc.uploadFile(file)).rejects.toThrow();
    expect(slack.callsTo("files.getUploadURLExternal")).toHaveLength(0);
    vi.spyOn(store, "stageUpload").mockRejectedValueOnce(new Error("unavailable"));
    await expect(svc.uploadFile(file)).rejects.toThrow(/No file was shared/);
    expect(slack.callsTo("files.completeUploadExternal")).toHaveLength(0);
    slack.handlers["files.completeUploadExternal"] = () => { throw new Error("timeout"); };
    await expect(svc.uploadFile(file)).rejects.toThrow(/Do not retry/);
    await expect(svc.uploadFile(file)).rejects.toThrow(/pending/);
    expect(slack.callsTo("files.getUploadURLExternal")).toHaveLength(2);
    expect(slack.callsTo("files.completeUploadExternal")).toHaveLength(1);
  });
});

async function sharedChannel() {
  const { svc, store, client, slack } = await makeService();
  const peer = new ClientService({ ...client, id: "b001" }, {
    slack: slack.api(), directory: new Directory(), threads: new ThreadCache(), store,
  });
  slack.handlers["conversations.history"] = () => ({ ok: true, messages: [{ ts: TS }] });
  slack.handlers["reactions.add"] = () => ({ ok: true });
  slack.handlers["reactions.remove"] = () => ({ ok: true });
  return { svc, store, client, slack, peer };
}

describe("shared bot reactions", () => {
  const like = { ts: TS, emoji: "thumbsup::skin-tone-3" };
  const alias = { ts: TS, emoji: ":+1::skin-tone-3:" };
  it("serializes competing aliases and does not claim another client's reaction", async () => {
    const { svc, peer, store, slack } = await sharedChannel();
    const results = await Promise.allSettled([svc.addReaction(like), peer.addReaction(alias)]);
    expect(results.filter((r) => r.status === "fulfilled" && r.value.startsWith("Reacted"))).toHaveLength(1);
    expect(slack.callsTo("reactions.add")).toHaveLength(1);
    expect(await store.canonicalEmoji(like.emoji)).toBe("+1::skin-tone-3");
    const [owner, other] = (await store.listPosted(svc.client.id, CH, "reaction")).length ? [svc, peer] : [peer, svc];
    await expect(owner.addReaction(alias)).resolves.toContain("Already reacted");
    await expect(other.addReaction(like)).resolves.toContain("not added by you");
    await expect(other.removeReaction(like)).rejects.toThrow(/only remove reactions/);
    await owner.removeReaction(alias);
    expect(slack.callsTo("reactions.remove")).toHaveLength(1);
  });

  it("recovers a confirmed removal before a replacement owner can add the emoji", async () => {
    const { svc, peer, store, slack } = await sharedChannel();
    await svc.addReaction(like);
    vi.spyOn(store, "forgetPosted").mockRejectedValueOnce(new Error("failed cleanup"));
    await expect(svc.removeReaction(alias)).resolves.toMatch(/do not retry/i);
    await peer.addReaction(alias);
    await expect(svc.removeReaction(like)).rejects.toThrow(/only remove reactions/);
    expect(slack.callsTo("reactions.remove")).toHaveLength(1);
    await peer.removeReaction(like);
  });

  it("leaves an uncertain removal locked while allowing other emoji", async () => {
    const { svc, peer, slack } = await sharedChannel();
    await svc.addReaction(like);
    slack.handlers["reactions.remove"] = () => { throw new Error("timeout"); };
    await expect(svc.removeReaction(alias)).rejects.toThrow(/Do not retry/);
    await expect(peer.addReaction(alias)).rejects.toThrow(/pending/);
    await expect(svc.removeReaction(like)).rejects.toThrow(/pending/);
    await peer.addReaction({ ts: TS, emoji: "eyes" });
    expect(slack.callsTo("reactions.add")).toHaveLength(2);
    expect(slack.callsTo("reactions.remove")).toHaveLength(1);
  });
});

describe("migration and receipt recovery", () => {
  const intent: WriteIntent = {
    clientId: "first", channelId: CH, kind: "message", action: "create",
    id: "operation", target: null, fingerprint: "hash",
  };
  async function migrated() {
    const client = openDatabase(":memory:");
    await applyMigrations(client);
    await client.execute(`INSERT INTO clients (id, key_hash, name, post_as_name)
      VALUES ('first','one','Pat','Pat App'),('second','two','Lee','Lee App')`);
    return { client, store: new LibsqlStore(client) };
  }

  it("rolls back the schema and marker on interruption and runs the repaired migration once", async () => {
    const { client } = await migrated();
    const dir = mkdtempSync(join(tmpdir(), "ledger-migration-"));
    const path = join(dir, "0005_test.sql");
    try {
      const sql = "ALTER TABLE posted_items ADD COLUMN test_marker INTEGER;";
      writeFileSync(path, sql + " DROP TABLE posted_items; SELECT * FROM no_such_table;");
      await expect(applyMigrations(client, dir)).rejects.toThrow();
      expect((await client.execute("SELECT name FROM _migrations WHERE name = '0005_test.sql'")).rows).toEqual([]);
      expect((await client.execute("PRAGMA table_info(posted_items)")).rows.map((r) => r.name)).toContain("client_id");
      writeFileSync(path, sql);
      const results = await Promise.all([applyMigrations(client, dir), applyMigrations(client, dir)]);
      expect(results.flat()).toEqual(["0005_test.sql"]);
    } finally {
      client.close();
      rmSync(dir, { recursive: true });
    }
  });

  it("normalizes historical aliases without choosing a winner for conflicting claims", async () => {
    const db = openDatabase(":memory:");
    try {
      for (const name of ["0001_init", "0002_posted_items_channel_key", "0003_posted_items_more_kinds"]) {
        await db.executeMultiple(readFileSync("migrations/" + name + ".sql", "utf8"));
      }
      await db.execute(`INSERT INTO clients (id, key_hash, name, post_as_name)
        VALUES ('first','one','Pat','Pat App'),('second','two','Lee','Lee App')`);
      await db.execute(`INSERT INTO posted_items(client_id, channel_id, kind, slack_id) VALUES
        ('first', 'C1', 'reaction', '1734260000.000001:thumbsup'),
        ('second', 'C1', 'reaction', '1734260000.000001:+1'),
        ('second', 'C2', 'reaction', '1734260000.000001:thumbsup::skin-tone-3')`);
      await db.executeMultiple(readFileSync("migrations/0004_write_ledger.sql", "utf8"));
      const store = new LibsqlStore(db);
      expect(await store.listPosted("first", "C1", "reaction")).toEqual([]);
      expect(await store.listPosted("second", "C1", "reaction")).toEqual([]);
      const disputed = await db.execute("SELECT original_id FROM legacy_reaction_conflicts ORDER BY client_id");
      expect(disputed.rows.map((row) => row.original_id)).toEqual([TS + ":thumbsup", TS + ":+1"]);
      expect(await store.listPosted("second", "C2", "reaction")).toEqual([TS + ":+1::skin-tone-3"]);
      expect((await db.execute("SELECT * FROM legacy_reaction_conflicts")).rows).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("restores accepted receipts across restarts and keeps unknown outcomes pending", async () => {
    const { client, store } = await migrated();
    try {
      await store.beginWrite(intent);
      await store.beginWrite({ ...intent, id: "uncertain", fingerprint: "other" });
      await store.acceptWrite(intent.id, TS);
      const restarted = new LibsqlStore(client);
      await restarted.recoverWrites();
      await restarted.recoverWrites();
      expect(await restarted.listPosted("first", CH, "message")).toEqual([TS]);
      expect((await client.execute("SELECT id FROM pending_writes")).rows).toEqual([{ id: "uncertain" }]);
      await resolvePendingWrite(client, "uncertain", null);
      expect((await client.execute("SELECT id FROM pending_writes")).rows).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("refuses conflicting or malformed manual receipts and checks scheduled identity across clients", async () => {
    const { client, store } = await migrated();
    try {
      await store.recordPosted("second", CH, "message", TS);
      await store.beginWrite(intent);
      await expect(resolvePendingWrite(client, intent.id, "bad")).rejects.toThrow(/Mismatched/);
      await expect(resolvePendingWrite(client, intent.id, TS)).rejects.toThrow();
      expect(await store.listPosted("first", CH, "message")).toEqual([]);
      const verified = "1734260000.000002";
      await resolvePendingWrite(client, intent.id, verified);
      expect(await store.listPosted("first", CH, "message")).toEqual([verified]);
      await store.recordPosted("second", CH, "scheduled", Q + "@1734260000");
      await store.beginWrite({ ...intent, kind: "scheduled", target: "@1734260001" });
      await expect(resolvePendingWrite(client, intent.id, Q + "@1734260000")).rejects.toThrow(/Mismatched/);
      await expect(resolvePendingWrite(client, intent.id, Q + "@1734260001")).rejects.toThrow();
      expect(await store.listPosted("first", CH, "scheduled")).toEqual([]);
    } finally {
      client.close();
    }
  });
});
