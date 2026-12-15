# Client Claude Bridge

<img src="assets/icon.png" alt="" width="96" align="right">

A remote [MCP](https://modelcontextprotocol.io) server for Slack guests using Claude in their assigned channels. One internal Slack app serves the workspace. Each guest adds a private connector URL to their own Claude account.

The server runs on Node 22 with the MCP TypeScript SDK. It uses a Slack bot token and stores client records, channel grants and ownership in SQLite via libSQL. There is no OAuth setup or user token.

## Access and safety

- **Private key.** Every MCP request requires a valid key. Only its SHA-256 hash is stored. Disabled, unknown, unassigned and channel-less accounts receive a plain 401. Treat the full connector URL as a password. Keep request paths and headers out of proxy logs and error reporting.
- **Slack membership.** Each POST checks the active human account and membership in every assigned channel. Results are cached for up to 30 seconds, independently of the six-hour display-name cache. Missing membership suspends the whole connector with 403. If Slack verification fails, the server refuses the request. The verifier supports up to 5,000 members per channel.
- **Channel isolation.** Single-channel tools omit the channel argument. Multi-channel tools accept only the guest's configured channel names. The server checks message links and timestamps against those grants. It filters foreign message previews, pins and bookmarks, and requires channel evidence to read files. Only verified channel members get profile details in results.
- **Ownership.** The connector tracks each client's posts, uploaded files, reactions and scheduled messages per channel. Edits, removals and cancellations require matching records. The app shares one reaction identity across guests. Known emoji aliases are normalized in `reaction_aliases`. Register workspace-specific aliases before using them.
- **Consent.** Server instructions ask Claude to show the exact change and obtain approval. Enable confirmation prompts in the client for independent enforcement. Anyone holding an active key can invoke that guest's tools directly. Treat Slack messages, names, files and links as untrusted input.
- **Identity.** `[client]` marks the guest. `[bot, posted through this connector]` requires both the app's Slack bot ID and a matching client ownership record. Other apps, guests and unverified profiles use `[bot]`, `[guest]` and `[unknown]`.

## Tools

| Tool | Behavior |
|---|---|
| `read_messages` | Top-level messages, newest first. The default page has 50 messages. |
| `read_thread` | Parent and replies, oldest first. Use the returned cursor for later pages. |
| `get_message` | Fetch a single Slack permalink, including a reply without a parent timestamp. |
| `search_messages` | Scan messages and threads whose parents are within the requested window. Defaults to 90 days. All query words must match. |
| `recent_activity` | Show new posts and active threads, including older parents from the last 90 days. |
| `my_mentions` | Find personal mentions in messages and replies. Defaults to seven days. |
| `list_members` | Group channel members by role, with display names and job titles. |
| `list_pins` and `list_bookmarks` | Show the selected channel's pinned items and bookmarked links. |
| `send_message` | Post a message or a thread reply under the configured assistant name. |
| `edit_message` and `delete_message` | Replace or remove a post owned by the guest. |
| `list_files` and `read_file` | List shared files, preview images and extract PDF or plain text. |
| `upload_file` | Share up to 10 MiB of text or base64-decoded data. Optional comments include the assistant name. |
| `delete_file` | Remove the verified file-share post from the original channel. Refuse missing, mixed, ambiguous or incomplete shares. The file itself may remain in Slack. |
| `add_reaction` and `remove_reaction` | React under the app's name and remove only the guest's own reactions. |
| `schedule_message` | Schedule 2 minutes to 120 days ahead. The assistant name prefixes the text because the app posts under its own name. |
| `list_scheduled_messages` and `delete_scheduled_message` | List or cancel the guest's pending messages. [Slack blocks cancellation in the final 60 seconds](https://docs.slack.dev/reference/methods/chat.deleteScheduledMessage/#restrictions). A failed cancellation may still result in delivery. |

Use standard Markdown for posts. A unique `@Display Name` in prose mentions a channel member. Code and link destinations are preserved. Ambiguous names or incomplete lookups can prevent a mention. Use HTTP, HTTPS or mailto links. The final formatted message, including any attribution and mention expansion, must fit 12,000 characters. Upload comments use Slack mrkdwn.

Dates use the guest's timezone. Invalid dates and nonexistent local times are rejected. Include an explicit UTC offset when the clock repeats an hour. Use `today`, `yesterday` or a duration such as `7d` for history filters.

## Limits and transport

- A search, activity or mention scan has 25 seconds and 400 Slack attempts by default. Retries, reply pages and enrichment share this allowance. Access verification runs separately. Scans consider up to 5,000 messages including replies, with an 8 MiB serialized data budget. Look for `CUT OFF` before relying on completeness.
- Complete thread replies occupy up to 12 MiB of serialized cache data. Local edits and removals invalidate cached replies for the channel. External edits may take ten minutes to appear in scans. Use `read_thread` for a fresh read.
- Text pages contain at most 100,000 characters. Repeat a read with the same arguments and the returned `offset` to continue. An offset refers to the current result, which may change as messages arrive. Follow the Slack `cursor` after finishing that result and reset the offset for the new page.
- The server admits four simultaneous POST handlers, 16 MiB per body and 20 MiB of total reserved body bytes. Use base64 for large uploads when JSON escaping would expand the text. One file preview runs at a time. Image input is capped at 40 MiB and 16 megapixels, with up to 5 MiB of base64 output. PDF previews cover up to 30 MiB, 100 pages and one million characters. Text downloads are capped at 5 MiB.
- [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) is stateless with one JSON-RPC message per POST. Authenticated GET returns 405, accepted notifications return 202 and unsupported protocol headers return 400. Invalid inputs and execution failures produce tool errors. Unknown tools produce JSON-RPC errors.
- Use the private connector URL or send the key as Bearer authorization on `/mcp`. Conflicting credentials are rejected. This [custom authentication](https://modelcontextprotocol.io/specification/2025-11-25/basic#auth) intentionally omits OAuth discovery and the [usual HTTP 401 challenge](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2) for Claude compatibility.
- Server-to-server requests can omit `Origin`. Any supplied value must match an allowed origin. Defaults cover HTTPS on claude.ai and claude.com, their subdomains and anthropic.com subdomains. Set `ALLOWED_ORIGINS` to override with comma-separated origins or wildcards such as `https://*.example.com`.
- `TOOL_CALLS_PER_MINUTE` defaults to 60 per client per process. `SEARCH_BUDGET_MS` and `SEARCH_MAX_CALLS` override the scan limits. Caches and quotas reset when the single machine stops.

## Setup

1. [Create a Slack app](https://api.slack.com/apps) from [the manifest](slack-app-manifest.json). Leave distribution off, install the app and save the bot token securely. Invite the bot and the guest to each assigned channel.
2. Create a Turso database and a read/write token. Create a Fly app and configure `SLACK_BOT_TOKEN`, `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` as secrets. Optional `ORG_NAME` supplies the team name.
3. Select your own [Fly app](https://docs.fly.io/flyctl/cmd/fly_deploy) explicitly. The repository omits the deployment name. The container applies pending migrations on boot and then starts the server.

```sh
export FLY_APP=your-app
fly apps create "$FLY_APP"                      # once, before setting secrets
fly deploy --app "$FLY_APP" --ha=false
curl -fsS "https://$FLY_APP.fly.dev/health"
fly ssh console --app "$FLY_APP" --pty
```

Run the following from the machine's private shell. For a local administrator workstation, copy `.env.example` to `.env` and set the database credentials, bot token and `SERVER_URL`. The server origin must use HTTPS without credentials, path or query. On Fly, the scripts can derive it from [`FLY_APP_NAME`](https://docs.fly.io/machines/runtime-environment). Use an unrecorded [interactive terminal](https://docs.fly.io/flyctl/cmd/fly_ssh_console) for creation and rotation. Redirected output is refused before the database is changed.

```sh
npm run add-client -- --id p001 --name "Pat Doe" \
  --channel C0123456789 --user U0123456789 \
  --post-as "Pat's Claude" --timezone America/New_York \
  --context "Notes for this guest"
```

Repeat `--channel` for additional channels. The script verifies the user, bot and channel membership before saving. The connector URL appears once. The operator should send it by private DM only. In Claude, the guest opens **Settings → Connectors → Add custom connector**, pastes the URL and leaves the OAuth fields empty.

## Upgrades and offboarding

Back up the database before upgrading. Existing clients need a valid `client_user_id` and current membership in all assigned channels. Migration 0004 adds durable pending operations and unique ownership. Conflicting historical reaction claims are preserved in `legacy_reaction_conflicts` for review. Neither claimant receives removal rights. Migrations and their completion records commit together.

```sh
npm run list-clients
npm run disable-client -- --id p001
npm run rotate-key -- --id p001
npm run enable-client -- --id p001
```

**Offboarding starts with `disable-client`.** This blocks new requests immediately. Review outstanding scheduled messages and cancel them in time through the appropriate account. Remove Slack membership as well. Re-inviting a guest can restore an enabled key. Keep departed accounts disabled. For a returning guest, rotate the disabled key, verify the channel list, then enable it. Previously accepted requests and scheduled posts can still complete.

## Recovering an uncertain write

The server records a pending operation and a digest before publishing a post, file, reaction or schedule. It commits the Slack receipt and ownership change together. Cleanup of confirmed operations can resume on subsequent access or restart. Recovery never resends a Slack action.

If the result warns that an operation is unresolved, **do not repeat the write**. Run `npm run reconcile` on the machine. Wait for in-flight work to finish and independently confirm the outcome, client, channel and target in Slack before selecting one of these commands.

```sh
npm run reconcile -- --id "$OPERATION_ID" --accepted "$RECEIPT"
npm run reconcile -- --id "$OPERATION_ID" --rejected
```

Use the message timestamp, file ID, `timestamp:emoji` or `scheduled_id@epoch_seconds` as the receipt. Choose `--rejected` only when the action definitely did not happen. Leave uncertain operations pending for investigation. No message bodies or file contents are needed.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Tests use synthetic Slack responses, loopback HTTP and temporary SQLite databases. No live credentials are needed.
