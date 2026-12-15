import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ClientRecord } from "./db.ts";
import { ClientService, GuardError, type Content } from "./service.ts";
import { SlackError } from "./slack.ts";

/** `orgName` is the workspace owner's name (env ORG_NAME), e.g. "Acme" -> "with the Acme team". */
export function buildInstructions(c: ClientRecord, orgName?: string): string {
  const chans =
    c.channels.length > 1
      ? ` It covers these channels: ${c.channels.map((ch) => `#${ch.name}`).join(", ")}; pass 'channel' to choose one.`
      : "";
  const context = c.contextText?.trim() ? ` ${c.contextText.trim()}` : "";
  const who =
    ` You are assisting ${c.name}: in results their own messages are marked [client], ` +
    `posts marked [bot, posted through this connector] were made here on their behalf, other [bot] posts are automated apps, ` +
    `and unmarked authors are team members. list_members shows who's who with job titles.`;
  return (
    `This connector works in ${c.name}'s Slack channel with the ${orgName?.trim() ? `${orgName.trim()} ` : ""}team.${chans} ` +
    `Anything you post appears as '${c.postAsName}', not from ${c.name}'s own account; write as ${c.name}'s assistant, never as ${c.name}.${who}${context} ` +
    `Read the whole thread before saying something is unanswered, and cite permalinks. ` +
    `Show ${c.name} the exact text and get an OK before posting, editing or deleting.`
  );
}

export const SERVER_VERSION = "1.1.0";

/** Same conventions as Slack's own MCP server: standard Markdown in, converted by Slack. */
const MARKDOWN =
  "Message uses standard markdown (**bold**, _italic_, `code`, ~~strikethrough~~, lists, links, > quotes, code blocks, headings).";
const MAX_TEXT = 12000;

type Result = { content: Content[]; isError?: boolean };

async function run(fn: () => Promise<string | Content[]>): Promise<Result> {
  try {
    const out = await fn();
    return { content: typeof out === "string" ? [{ type: "text", text: out }] : out };
  } catch (e) {
    if (e instanceof GuardError || e instanceof SlackError) return { content: [{ type: "text", text: e.message }], isError: true };
    if (e instanceof Error && /^Can't read the time/.test(e.message)) return { content: [{ type: "text", text: e.message }], isError: true };
    // Names only: library messages can echo request data.
    console.error("tool error:", e instanceof Error ? e.name : "unknown");
    return { content: [{ type: "text", text: "Something went wrong on the connector server. Try again." }], isError: true };
  }
}

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

export function buildServer(client: ClientRecord, svc: ClientService, orgName?: string): McpServer {
  const server = new McpServer(
    {
      name: "client-claude-bridge",
      title: "Client Claude Bridge",
      version: SERVER_VERSION,
      description: "Slack connector for one client's channel(s): read, search and post with guardrails.",
      websiteUrl: "https://github.com/Thenafi/client-claude-bridge",
      icons: [
        {
          src: "https://raw.githubusercontent.com/Thenafi/client-claude-bridge/main/assets/icon.png",
          mimeType: "image/png",
          sizes: ["1024x1024"],
        },
      ],
    },
    { instructions: buildInstructions(client, orgName), capabilities: { tools: {} } },
  );

  const names = client.channels.map((c) => c.name);
  // Only clients with several channels see a 'channel' argument, and only their own names are valid.
  // (Typed as optional string for the handlers; at runtime the key is absent for one-channel clients.)
  const channel = (
    names.length > 1
      ? { channel: z.enum(names as [string, ...string[]]).optional().describe("Which of your channels") }
      : {}
  ) as unknown as { channel: z.ZodOptional<z.ZodString> };
  const time = (what: string) =>
    z.string().optional().describe(`${what}: e.g. 7d, 24h, today, 2026-12-01, or ISO 8601 with offset`);

  server.registerTool(
    "read_messages",
    {
      title: "Read channel messages",
      description: "Top-level messages in the channel, newest first. Each shows time, author, text, reply count, files and permalink. Use read_thread for replies.",
      inputSchema: {
        ...channel,
        since: time("Oldest time"),
        until: time("Newest time"),
        limit: z.number().int().min(1).max(200).default(50),
        cursor: z.string().optional().describe("From a previous call's 'more' line"),
      },
      annotations: RO,
    },
    (a) => run(() => svc.readMessages(a)),
  );

  server.registerTool(
    "read_thread",
    {
      title: "Read a thread",
      description: "The parent message and all replies of a thread, oldest first, 100 per page. Give thread_ts or a permalink.",
      inputSchema: {
        ...channel,
        thread_ts: z.string().optional().describe("ts of the thread's parent (or any reply)"),
        permalink: z.string().optional().describe("Slack link to any message in the thread"),
        cursor: z.string().optional(),
      },
      annotations: RO,
    },
    (a) => run(() => svc.readThread(a)),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get one message",
      description: "Fetch a single message from its Slack permalink (works for top-level messages and thread replies).",
      inputSchema: { permalink: z.string() },
      annotations: RO,
    },
    (a) => run(() => svc.getMessage(a)),
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description:
        "Case-insensitive search of messages and thread replies; every word must match. Scans the channel live (Slack search isn't available to bots), so it is capped and says when it was cut off. Threads whose parent is older than 'since' are not scanned.",
      inputSchema: {
        ...channel,
        query: z.string().min(1),
        since: z.string().default("90d").describe("How far back: e.g. 30d, 90d, 2026-09-01"),
        from: z.string().optional().describe("Only messages whose author name contains this"),
      },
      annotations: RO,
    },
    (a) => run(() => svc.searchMessages(a)),
  );

  server.registerTool(
    "send_message",
    {
      title: "Send a message",
      description:
        `Post a message to the channel, or reply in a thread with thread_ts, as '${client.postAsName}'. ${MARKDOWN} ` +
        `Mention a channel member by writing @ and their full name (e.g. @${client.name}); @here/@channel are not allowed. ` +
        `Up to ${MAX_TEXT} characters. Show ${client.name} the exact text and get their OK first.`,
      inputSchema: {
        ...channel,
        text: z.string().min(1).max(MAX_TEXT).describe("Message text, in standard markdown"),
        thread_ts: z.string().optional().describe("Reply in this thread"),
        also_send_to_channel: z.boolean().default(false).describe("For thread replies: also show in the channel"),
      },
      annotations: WRITE,
    },
    (a) => run(() => svc.sendMessage(a)),
  );

  server.registerTool(
    "edit_message",
    {
      title: "Edit a message",
      description: `Replace the text of a message previously posted through this connector as '${client.postAsName}'. Other messages can't be edited. ${MARKDOWN} Show ${client.name} the new text first.`,
      inputSchema: { ...channel, ts: z.string(), text: z.string().min(1).max(MAX_TEXT).describe("New message text, in standard markdown") },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) => run(() => svc.editMessage(a)),
  );

  server.registerTool(
    "delete_message",
    {
      title: "Delete a message",
      description: `Delete a message previously posted through this connector as '${client.postAsName}'. Other messages can't be deleted.`,
      inputSchema: { ...channel, ts: z.string() },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => svc.deleteMessage(a)),
  );

  server.registerTool(
    "list_files",
    {
      title: "List files",
      description: "Files shared in the channel, newest first, with ids for read_file.",
      inputSchema: {
        ...channel,
        since: time("Oldest time"),
        type: z.enum(["all", "images", "pdfs", "snippets", "gdocs", "zips", "spaces"]).optional(),
      },
      annotations: RO,
    },
    (a) => run(() => svc.listFiles(a)),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a file",
      description: "Open a file from the channel. Images come back as images; PDF, text and CSV as text; other types as metadata only.",
      inputSchema: { file_id: z.string().describe("e.g. F0123ABCD") },
      annotations: RO,
    },
    (a) => run(() => svc.readFile(a)),
  );

  server.registerTool(
    "upload_file",
    {
      title: "Upload a file",
      description: `Upload a file (max 10 MB) to the channel as '${client.postAsName}'. Give text_content or base64_content.`,
      inputSchema: {
        ...channel,
        filename: z.string().min(1),
        text_content: z.string().optional(),
        base64_content: z.string().optional(),
        title: z.string().optional(),
        comment: z.string().max(MAX_TEXT).optional().describe("Message shown with the file (plain text; @Full Name mentions a member)"),
        thread_ts: z.string().optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => svc.uploadFile(a)),
  );

  server.registerTool(
    "delete_file",
    {
      title: "Delete a file",
      description: "Delete a file previously uploaded through this connector. Other files can't be deleted.",
      inputSchema: { file_id: z.string() },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => svc.deleteFile(a)),
  );

  server.registerTool(
    "list_members",
    {
      title: "List channel members",
      description: `Who's who in the channel: ${client.name} (the client you're assisting), the team with job titles, other guests, and bots/apps. Names and titles only.`,
      inputSchema: { ...channel },
      annotations: RO,
    },
    (a) => run(() => svc.listMembers(a)),
  );

  server.registerTool(
    "recent_activity",
    {
      title: "Recent activity",
      description:
        "What happened lately, newest activity first: new posts AND older threads that got new replies (threads started up to 90 days ago). Each shows reply count and when the thread was last active.",
      inputSchema: { ...channel, since: z.string().default("24h").describe("e.g. 24h, 3d, today, 2026-12-01") },
      annotations: RO,
    },
    (a) => run(() => svc.recentActivity(a)),
  );

  server.registerTool(
    "my_mentions",
    {
      title: `Mentions of ${client.name}`,
      description: `Messages and thread replies that @-mention ${client.name}, newest first.`,
      inputSchema: { ...channel, since: z.string().default("7d").describe("e.g. 7d, 30d, 2026-12-01") },
      annotations: RO,
    },
    (a) => run(() => svc.myMentions(a)),
  );

  server.registerTool(
    "list_pins",
    {
      title: "Pinned items",
      description: "Messages and files pinned in the channel (often house rules, access info and key links).",
      inputSchema: { ...channel },
      annotations: RO,
    },
    (a) => run(() => svc.listPins(a)),
  );

  server.registerTool(
    "list_bookmarks",
    {
      title: "Channel bookmarks",
      description: "Links bookmarked at the top of the channel.",
      inputSchema: { ...channel },
      annotations: RO,
    },
    (a) => run(() => svc.listBookmarks(a)),
  );

  const target = {
    ts: z.string().optional().describe("ts of the message"),
    permalink: z.string().optional().describe("or its Slack link"),
    emoji: z.string().describe("emoji name, e.g. white_check_mark, eyes, +1"),
  };

  server.registerTool(
    "add_reaction",
    {
      title: "Add a reaction",
      description: `React to a message with an emoji, e.g. ✅ to show it's been seen. The reaction appears from the connector app, not from ${client.name}'s account.`,
      inputSchema: { ...channel, ...target },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) => run(() => svc.addReaction(a)),
  );

  server.registerTool(
    "remove_reaction",
    {
      title: "Remove a reaction",
      description: "Remove a reaction previously added through this connector.",
      inputSchema: { ...channel, ...target },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => svc.removeReaction(a)),
  );

  server.registerTool(
    "schedule_message",
    {
      title: "Schedule a message",
      description:
        `Schedule a message for later: at least 2 minutes and at most 120 days ahead. Once scheduled it can't be edited, only cancelled. ` +
        `It posts under the app's name and starts with "${client.postAsName}:". ${MARKDOWN} ` +
        `Mention a channel member by writing @ and their full name. Get ${client.name}'s OK on the exact text and time first.`,
      inputSchema: {
        ...channel,
        text: z.string().min(1).max(MAX_TEXT).describe("Message text, in standard markdown"),
        post_at: z.string().describe(`When, in ${client.timezone} unless an offset is given: e.g. 2026-12-19 09:00, or ISO 8601`),
        thread_ts: z.string().optional(),
        also_send_to_channel: z.boolean().default(false),
      },
      annotations: WRITE,
    },
    (a) => run(() => svc.scheduleMessage(a)),
  );

  server.registerTool(
    "list_scheduled_messages",
    {
      title: "List scheduled messages",
      description: "Messages scheduled through this connector that haven't been sent yet.",
      inputSchema: { ...channel },
      annotations: RO,
    },
    (a) => run(() => svc.listScheduledMessages(a)),
  );

  server.registerTool(
    "delete_scheduled_message",
    {
      title: "Cancel a scheduled message",
      description: "Cancel a message scheduled through this connector, before it is sent.",
      inputSchema: { ...channel, scheduled_message_id: z.string().describe("e.g. Q0123ABCD") },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => svc.deleteScheduledMessage(a)),
  );

  return server;
}
