import { readdirSync, readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { hashKey } from "../src/auth.ts";
import { LibsqlStore } from "../src/db.ts";
import { Directory } from "../src/people.ts";
import { ClientService, type Media } from "../src/service.ts";
import { SlackApi } from "../src/slack.ts";
import { ThreadCache } from "../src/threads.ts";

export const PAT_KEY = "patkey_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const BOB_KEY = "bobkey_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
export const OFF_KEY = "offkey_cccccccccccccccccccccccccccccccccccc";

/** In-memory Turso/SQLite with the real migration and two clients. */
export async function makeStore() {
  const db = createClient({ url: ":memory:" });
  for (const f of readdirSync("migrations").filter((x) => x.endsWith(".sql")).sort()) {
    await db.executeMultiple(readFileSync(`migrations/${f}`, "utf8"));
  }
  await db.batch([
    { sql: "INSERT INTO clients (id,key_hash,name,client_user_id,timezone,post_as_name,context_text) VALUES (?,?,?,?,?,?,?)",
      args: ["p001", hashKey(PAT_KEY), "Pat Doe", "U0PATDOE01", "America/New_York", "Pat's Claude", "Keep units separate."] },
    { sql: "INSERT INTO client_channels VALUES (?,?,?)", args: ["p001", "C0PAT0001", "p001-lakeview"] },
    { sql: "INSERT INTO clients (id,key_hash,name,client_user_id,timezone,post_as_name) VALUES (?,?,?,?,?,?)",
      args: ["b001", hashKey(BOB_KEY), "Bob", "U0BOB0001", "UTC", "Bob's Claude"] },
    { sql: "INSERT INTO client_channels VALUES (?,?,?)", args: ["b001", "C0BOB0001", "b001-lakehouse"] },
    { sql: "INSERT INTO client_channels VALUES (?,?,?)", args: ["b001", "C0BOB0002", "b001-cabin"] },
    { sql: "INSERT INTO clients (id,key_hash,name,enabled,timezone,post_as_name) VALUES (?,?,?,0,?,?)",
      args: ["off", hashKey(OFF_KEY), "Disabled Person", "UTC", "Off"] },
    { sql: "INSERT INTO client_channels VALUES (?,?,?)", args: ["off", "C0OFF0001", "off-channel"] },
  ], "write");
  return new LibsqlStore(db);
}

export type Handler = (params: Record<string, string>) => any;

/** Fake Slack Web API. Records every call; unknown methods fail loudly. */
export class FakeSlack {
  calls: { method: string; params: Record<string, string> }[] = [];
  downloads: string[] = [];
  handlers: Record<string, Handler> = {
    "auth.test": () => ({ ok: true, url: "https://example.slack.com/", bot_id: "BAPP", user_id: "UBOT" }),
    "conversations.members": (p) => ({ ok: true, members: p.channel?.startsWith("C0BOB")
      ? ["U0BOB0001", "USTAFF1", "UBOT"] : ["U0PATDOE01", "USTAFF1", "UBOT", "UGUEST1", "U0001", "U0002", "U0003"] }),
    "users.info": (p) => ({ ok: true, user: { deleted: false, ...(USERS[p.user!] ?? { id: p.user, name: p.user, profile: {} }) } }),
    "bots.info": (p) => ({ ok: true, bot: { id: p.bot, name: "HelperBot" } }),
  };
  files: Record<string, { body: string; type: string }> = {};

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.startsWith("https://files.slack.com/")) {
      this.downloads.push(url);
      const f = this.files[url];
      return f ? new Response(f.body, { headers: { "content-type": f.type } }) : new Response("nope", { status: 404 });
    }
    if (url.startsWith("https://upload.example/")) return new Response("OK");
    const method = url.replace("https://slack.com/api/", "");
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    this.calls.push({ method, params });
    const h = this.handlers[method];
    if (!h) return Response.json({ ok: false, error: `unexpected_method_${method}` });
    return Response.json(h(params));
  };

  api() {
    return new SlackApi("xoxb-test", this.fetch);
  }

  callsTo(method: string) {
    return this.calls.filter((c) => c.method === method);
  }
}

export const USERS: Record<string, any> = {
  U0PATDOE01: {
    id: "U0PATDOE01", name: "pat", real_name: "Pat Doe",
    profile: { display_name: "Pat Doe", real_name: "Pat Doe", title: "Owner", email: "pat@example.com", phone: "+1 555 0100" },
  },
  USTAFF1: { id: "USTAFF1", name: "sam", profile: { display_name: "Sam", title: "Ops", email: "sam@example.com", phone: "555" } },
  UBOT: { id: "UBOT", name: "opsbot", is_bot: true, profile: { real_name: "OpsBot", email: "bot@example.com" } },
};

export const fakeMedia: Media = {
  async fitImage(bytes, mimetype) {
    return { data: bytes, mimeType: mimetype };
  },
  async pdfText() {
    return { pages: 1, text: "pdf text" };
  },
};

export async function makeService(clientKey = PAT_KEY) {
  const store = await makeStore();
  const slack = new FakeSlack();
  const client = (await store.findClientByKeyHash(hashKey(clientKey)))!;
  const svc = new ClientService(client, {
    slack: slack.api(),
    store,
    directory: new Directory(),
    threads: new ThreadCache(),
    media: fakeMedia,
  });
  return { store, slack, client, svc };
}
