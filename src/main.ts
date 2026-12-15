import { createServer } from "node:http";
import { createHandler } from "./app.ts";
import { LibsqlStore, openDatabase } from "./db.ts";
import { media } from "./media.ts";
import { Directory } from "./people.ts";
import { SlackApi } from "./slack.ts";
import { ThreadCache } from "./threads.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return v;
}

const token = need("SLACK_BOT_TOKEN");
const db = openDatabase(need("TURSO_DATABASE_URL"), process.env.TURSO_AUTH_TOKEN);

const handler = createHandler({
  store: new LibsqlStore(db),
  slack: () => new SlackApi(token),
  directory: new Directory(),
  threads: new ThreadCache(),
  media,
  orgName: process.env.ORG_NAME,
  allowedOrigins: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
  toolCallsPerMinute: Number(process.env.TOOL_CALLS_PER_MINUTE) || undefined,
  limits: {
    searchBudgetMs: Number(process.env.SEARCH_BUDGET_MS) || undefined,
    searchMaxCalls: Number(process.env.SEARCH_MAX_CALLS) || undefined,
  },
});

const port = Number(process.env.PORT) || 8080;
const server = createServer(handler);
server.requestTimeout = 120_000;
server.listen(port, "0.0.0.0", () => console.log(`listening on :${port}`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
