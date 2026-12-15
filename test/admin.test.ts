import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { serverOrigin } from "../scripts/lib.ts";
import { openDatabase } from "../src/db.ts";
import { applyMigrations } from "../src/migrations.ts";

describe("operator tools", () => {
  it("requires a clean HTTPS origin, with an optional Fly runtime default", () => {
    expect(serverOrigin("https://example.test/")).toBe("https://example.test");
    expect(serverOrigin(undefined, "example-app")).toBe("https://example-app.fly.dev");
    for (const invalid of [undefined, "", "http://example.test", "https://user@example.test", "https://example.test/extra",
      "https://example.test/?value", "https://example.test/#fragment", "not-a-url"]) {
      expect(() => serverOrigin(invalid)).toThrow("SERVER_URL");
    }
  });

  it("keeps the previous hash on preflight failure and refuses unsafe operator input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-admin-"));
    const url = pathToFileURL(join(dir, "test.db")).href;
    const db = openDatabase(url);
    const run = (name: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("scripts", name + ".ts"), ...args], {
        cwd: dir, env: { TURSO_DATABASE_URL: url, ...extra }, encoding: "utf8",
      });
    try {
      await applyMigrations(db);
      await db.execute("INSERT INTO clients(id, key_hash, name, post_as_name) VALUES ('p001','old','Pat','Pat Assistant')");
      for (const env of [{}, { SERVER_URL: "http://example.test" }, { SERVER_URL: "https://example.test" }]) {
        const result = run("rotate-key", ["--id", "p001"], env);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/SERVER_URL|private terminal/);
        expect(result.stdout).toBe("");
        expect((await db.execute("SELECT key_hash FROM clients")).rows[0]?.key_hash).toBe("old");
      }
      const invalid = run("add-client", ["--id", "p002", "--name", "Pat", "--channel", "C0PAT0001", "--post-as", "Assistant"]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("--user");
      expect((await db.execute("SELECT id FROM clients")).rows).toHaveLength(1);
      expect(run("disable-client", ["--id", "p001"]).status).toBe(0);
      expect(run("enable-client", ["--id", "p001"]).status).toBe(1);
      expect((await db.execute("SELECT enabled FROM clients")).rows[0]?.enabled).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
