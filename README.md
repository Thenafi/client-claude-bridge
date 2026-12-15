# Client Claude Bridge

<img src="assets/icon.png" alt="" width="96" align="right">

A small remote [MCP](https://modelcontextprotocol.io) server that lets **Slack guests**
use Claude in **their own channel, and only that channel**.

Single-channel and multi-channel guests can't connect apps such as Claude to a Slack
workspace. This server bridges the gap. The workspace runs one internal Slack app, and
each guest adds this server to their Claude account as a custom connector, with a URL
that contains their personal key. There's no OAuth.

```
Guest's Claude ──(URL with key)──▶ this server ──(bot token)──▶ Slack
                                    │
                                    └─ key → which guest, which channel(s)
```

- **Runtime:** Node 22 + the official MCP TypeScript SDK (stateless Streamable HTTP), on [Fly.io](https://fly.io)
- **Storage:** SQLite via [Turso](https://turso.tech) (libSQL): three small tables
- **Slack:** one internal app with **bot scopes only** (no user token, so no DMs and no channels the bot isn't in)

## How guests are kept apart

The bot can sit in many guests' channels, so isolation is enforced in server code and
never left to the client:

| Guard | Where |
|---|---|
| Key → guest by sha256 hash (keys are never stored). Unknown or disabled keys get `401` plain text, with no `WWW-Authenticate` and no `/.well-known/*`, so Claude doesn't try OAuth | `src/auth.ts`, `src/app.ts` |
| No tool takes a channel ID. A guest with one channel always uses it. A guest with several gets a `channel` argument whose only allowed values are *their* channel names | `src/tools.ts`, `resolveChannel` |
| Permalinks, `ts` and threads are checked against the guest's channels before Slack is asked | `assertChannelId`, `threadParent` |
| A file's shares must include the guest's channel before it's read or deleted | `guardedFileInfo`, `deleteFile` |
| Text from other channels that was **quoted into** a guest's channel (link unfurls, forwarded messages) is hidden | `visibleAttachments` |
| Edit/delete/un-react/cancel only what this guest created (recorded per channel in `posted_items`) | `assertOwnPost` |
| People: only name, title and bot flag ever leave the server (no email, phone, …) | `personFromSlackUser` |
| URLs and headers are never logged, and error logs carry only error names | `src/app.ts`, `src/tools.ts` |

`test/isolation.test.ts` runs every tool against a fake Slack and asserts that every call
names only the guest's channel and that quoted content from elsewhere never comes out.

## Tools

| Tool | Notes |
|---|---|
| `read_messages(since?, until?, limit=50, cursor?)` | Top-level messages, newest first |
| `read_thread(thread_ts \| permalink, cursor?)` | Parent + replies, 100 per page |
| `get_message(permalink)` | Both `/p<ts>` and `?thread_ts=` link forms |
| `search_messages(query, since=90d, from?)` | Bots can't use Slack search, so this scans history and threads live (capped at about 25 s / 400 calls, and says when it was cut off). Thread replies are cached in memory |
| `send_message(text, thread_ts?, also_send_to_channel=false)` | Posts under the guest's `post_as_name`. Text is standard Markdown (sent as Slack's `markdown_text`, like Slack's own MCP server). `@Full Name` becomes a real mention; hand-typed `<!channel>`, `<@U…>` and `@here` are defused |
| `edit_message(ts, text)` / `delete_message(ts)` | Own posts only |
| `list_files(since?, type?)` / `read_file(file_id)` | Images come back as images (≤5 MB, resized). PDF, text and CSV come back as text |
| `upload_file(filename, text_content \| base64_content, …)` / `delete_file(file_id)` | ≤10 MB. Delete works on own uploads only |
| `list_members()` | Who's who: the client, the team (with titles), other guests, bots. Names and titles only |
| `recent_activity(since=24h)` | New posts **and** older threads with new replies (threads started up to 90 days ago), newest activity first |
| `my_mentions(since=7d)` | Messages and thread replies that @-mention the guest |
| `list_pins()` / `list_bookmarks()` | The channel's pinned items and bookmarked links |
| `add_reaction(ts \| permalink, emoji)` / `remove_reaction(…)` | E.g. ✅ "seen". Remove works on own reactions only. Reactions show the app's name |
| `schedule_message(text, post_at, thread_ts?)` | 2 min to 120 days ahead. Slack doesn't apply custom names to scheduled posts, so the text starts with "*Name's Claude:*" |
| `list_scheduled_messages()` / `delete_scheduled_message(id)` | Own scheduled messages only, before they're sent |

Messages are compact text: ISO 8601 time in the guest's timezone, author (bots marked),
text with `<@U…>` turned into `@Name`, reply count and when the thread was last active, files, and permalink. Read tools carry
`readOnlyHint`; deletes carry `destructiveHint`.

Each guest gets server instructions built from their record: whose channel it is,
the name their posts appear under, their own context notes, and "show the exact text and
get an OK before posting, editing or deleting".

In results, the client's own messages are marked `[client]`, this connector's posts `[bot, posted through this connector]`, other apps `[bot]` and other guest accounts `[guest]`.

## MCP spec conformance (2025-11-25)

Streamable HTTP, stateless, JSON responses, tools only. `test/spec.test.ts` covers it:

- `Origin` is validated: requests without one (server-to-server) pass; a present, unlisted origin gets 403. Default list: claude.ai, claude.com and their subdomains, and anthropic.com subdomains (`ALLOWED_ORIGINS` overrides, comma-separated; `https://*.example.com` allowed).
- GET is 405 (no SSE stream); notifications get 202; an unsupported `MCP-Protocol-Version` gets 400; version negotiation and JSON-RPC handling come from the official SDK.
- Tool calls are rate-limited per client (`TOOL_CALLS_PER_MINUTE`, default 60); over the limit, the call returns a tool error Claude can relay.
- Tool failures are returned as results with `isError: true`.
- Authorization is the spec's optional part: this server uses a key (path or Bearer) instead of OAuth, which the spec permits.

## Setup

### 1. Slack app
1. <https://api.slack.com/apps> → **Create New App** → **From a manifest** → paste
   [`slack-app-manifest.json`](slack-app-manifest.json) → choose your workspace.
2. **Install App** → Allow → copy the **Bot User OAuth Token** (`xoxb-…`).
3. Leave distribution off. Internal apps keep the normal rate limits.

`chat:write.customize` lets each guest's posts show their own name (and optional icon).

### 2. Invite the bot to each guest channel
Open the channel → **Agents & apps** → **Add** → your app. Or type `/invite @<app name>`.

### 3. Database
Create a Turso database and a read/write token (dashboard or `turso db create`).

### 4. Deploy

```sh
fly apps create <your-app>            # then set `app` and SERVER_URL in fly.toml
fly secrets set SLACK_BOT_TOKEN=xoxb-… TURSO_DATABASE_URL=libsql://… TURSO_AUTH_TOKEN=… ORG_NAME="Your Company"
fly deploy                            # applies migrations on boot
curl https://<your-app>.fly.dev/health
```

`ORG_NAME` appears in the instructions ("…with the Your Company team"). The machine
sleeps when idle and wakes on the next request.

### 5. Add a guest
Run the scripts on the server, where the secrets already are (no `.env` needed):

```sh
curl -s https://<your-app>.fly.dev/health   # wake the machine
fly ssh console -C 'npm run add-client -- --id p001 --name "Pat Doe" \
  --channel C0123456789:p001-lakeview --user U0123456789 \
  --post-as "Pat'\''s Claude" --timezone America/New_York \
  --context "Notes Claude should know about this guest."'
```

This prints the connector URL **once**. Only its hash is stored. Other scripts:

```sh
npm run rotate-key -- --id p001      # new URL; the old one stops working at once
npm run disable-client -- --id p001  # URL returns 401
npm run enable-client -- --id p001
npm run list-clients                 # never prints keys or hashes
```

To run them from your own machine instead, copy `.env.example` to `.env`.

### 6. What to send the guest
Send the URL privately (a DM, not the shared channel, because Claude can read the channel):

> In Claude: **Settings → Connectors → Add custom connector**. Paste the URL, leave the
> OAuth fields empty, and click **Add**. Then turn it on from the tools menu in a chat.

## Development

```sh
npm install
npm test           # guards, key lookup, permalinks, isolation audit, HTTP surface
npm run typecheck
```

Tunables (env): `SEARCH_BUDGET_MS` (default 25000), `SEARCH_MAX_CALLS` (default 400).
