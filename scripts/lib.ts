import { existsSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { openDatabase } from "../src/db.ts";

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

export function connectorUrl(key: string): string {
  const base = process.env.SERVER_URL;
  if (!base) fail("SERVER_URL is not set (put it in .env, e.g. https://client-claude-bridge.fly.dev).");
  return `${base.replace(/\/+$/, "")}/mcp/${key}`;
}

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function requireId(id: string | undefined): string {
  if (!id || !CLIENT_ID_RE.test(id)) fail("--id is required: lowercase letters, digits, - or _.");
  return id;
}
