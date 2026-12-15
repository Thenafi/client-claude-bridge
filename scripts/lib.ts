import { existsSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { openDatabase } from "../src/db.ts";
import { SlackApi } from "../src/slack.ts";

/** Loads .env from the project root (Node 22 built-in). */
export function loadEnv(): void {
  if (existsSync(".env")) process.loadEnvFile(".env");
}

export function fail(msg: string): never {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

export function args<T extends ParseArgsConfig["options"]>(options: T) {
  try {
    return parseArgs({ options, strict: true, allowPositionals: false }).values;
  } catch (e) {
    fail((e as Error).message);
  }
}

export function db() {
  loadEnv();
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) fail("TURSO_DATABASE_URL is not set (put it in .env).");
  return openDatabase(url, process.env.TURSO_AUTH_TOKEN);
}

export function serverOrigin(base?: string, app?: string): string {
  const value = base ?? (app && /^[a-z0-9-]+$/.test(app) ? `https://${app}.fly.dev` : "");
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || (value !== url.origin && value !== url.origin + "/")) {
    throw new Error("Set SERVER_URL to an HTTPS origin without a path, credentials or query.");
  }
  return url.origin;
}

/** Do all checks before persisting the new hash. Do not send a key to redirected output. */
export function connectorUrl(key: string): string {
  let origin: string;
  try {
    origin = serverOrigin(process.env.SERVER_URL, process.env.FLY_APP_NAME);
  } catch (e) {
    fail((e as Error).message);
  }
  if (!process.stdout.isTTY) fail("This command needs a private terminal. On Fly use ssh console --pty.");
  return `${origin}/mcp/${key}`;
}

export function slackApi() {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) fail("SLACK_BOT_TOKEN is required to verify channel membership.");
  return new SlackApi(token);
}

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function requireId(id: string | undefined): string {
  if (!id || !CLIENT_ID_RE.test(id)) fail("--id is required: lowercase letters, digits, - or _.");
  return id;
}
