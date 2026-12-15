import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import type { Person } from "./people.ts";

export class MarkdownError extends Error {}

/** Keep hand-written control tokens inert. Only verified name matches introduce Slack IDs. */
export function defuseSlackControls(text: string): string {
  return text
    .replace(/<([!@#])/g, "<\u200b$1")
    .replace(/(^|[^\w])@(here|channel|everyone)\b/gi, "$1@\u200b$2");
}

function checkLink(target: string) {
  const url = URL.parse(target);
  if (!url || !["https:", "http:", "mailto:"].includes(url.protocol)) {
    throw new MarkdownError("Unsupported link. Use an absolute HTTPS, HTTP or mailto link.");
  }
}

function memberResolver(people: Person[], escape: (s: string) => string) {
  const matches = new Map<string, string | null>();
  const lengths = new Set<number>();
  const incomplete = people.some((p) => p.unknown);
  for (const p of people) {
    if (p.deleted || p.unknown || !p.name || !/^[UW][A-Z0-9]+$/.test(p.id)) continue;
    const name = p.name.toLowerCase();
    const previous = matches.get(name);
    matches.set(name, previous === undefined || previous === p.id ? p.id : null);
    lengths.add(p.name.length);
  }
  const longestFirst = [...lengths].sort((a, b) => b - a);

  return (text: string) => {
    const parts: string[] = [];
    let start = 0;
    for (const token of text.matchAll(/(?<![\p{L}\p{N}\p{M}_<@\\\u200b])@/gu)) {
      if (token.index < start) continue;
      for (const length of longestFirst) {
        const end = token.index + 1 + length;
        if (end > text.length || /^[\p{L}\p{N}\p{M}_]/u.test(text.slice(end))) continue;
        const id = matches.get(text.slice(token.index + 1, end).toLowerCase());
        if (id === undefined) continue;
        if (id === null) {
          throw new MarkdownError("More than one member has that name. Use a unique display name or remove the @ sign.");
        }
        if (incomplete) {
          throw new MarkdownError("Slack could not verify all member names. Remove the @ sign or retry later.");
        }
        parts.push(escape(text.slice(start, token.index)), `<@${id}>`);
        start = end;
        break;
      }
    }
    return parts.join("") + escape(text.slice(start));
  };
}

/**
 * Apply substitutions to source spans, keeping Markdown punctuation, code, link labels
 * and destinations intact. Slack upload comments additionally require mrkdwn escaping.
 */
export function formatOutgoing(text: string, people: Person[], comment = false): string {
  const escape = (s: string) => comment ? s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : s;
  const resolve = memberResolver(people, escape);
  // A bare URL can span several Markdown text nodes if its path contains emphasis delimiters.
  const bare = [...text.matchAll(/\b(?:[a-z][a-z\d+.-]*:\/\/|mailto:|www\.)[^\s<>]+/gi)];
  let nextUrl = 0;
  const out: string[] = [];
  let offset = 0;

  function visit(node: Nodes, label = false) {
    if (node.type === "link" || node.type === "image" || node.type === "definition") checkLink(node.url);
    if ("children" in node) {
      const inLabel = label || node.type === "link" || node.type === "linkReference";
      for (const child of node.children) visit(child, inLabel);
      return;
    }

    const begin = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (begin === undefined || end === undefined) return;
    out.push(escape(text.slice(offset, begin)));
    const raw = text.slice(begin, end);
    offset = end;
    if (node.type === "text") {
      // CommonMark decodes character references and backslash escapes. Reject disguised controls.
      const controls = (s: string) => defuseSlackControls(s).length - s.length;
      if (raw !== node.value && controls(node.value) > controls(raw)) {
        throw new MarkdownError("Remove encoded Slack mentions and channel controls before posting.");
      }
      const prose = (s: string) => (label ? escape : resolve)(defuseSlackControls(s));
      let cursor = begin;
      while (nextUrl < bare.length) {
        const link = bare[nextUrl]!;
        if (link.index >= end) break;
        const linkEnd = link.index + link[0].length;
        if (linkEnd <= begin) {
          nextUrl++;
          continue;
        }
        if (!/^www\./i.test(link[0])) checkLink(link[0]);
        const from = Math.max(cursor, link.index);
        out.push(prose(text.slice(cursor, from)), escape(text.slice(from, Math.min(end, linkEnd))));
        cursor = Math.min(end, linkEnd);
        if (linkEnd > end) break;
        nextUrl++;
      }
      out.push(prose(text.slice(cursor, end)));
    } else if (node.type === "html") {
      // CommonMark can classify <!channel> and similar Slack controls as HTML.
      out.push(escape(defuseSlackControls(raw)));
    } else if (node.type === "image" || node.type === "imageReference") {
      // Avoid interpreting explicit Slack control tokens inside image labels.
      out.push(escape(raw.replace(/<([!@#])/g, "<\u200b$1")));
    } else {
      out.push(escape(raw));
    }
  }

  visit(fromMarkdown(text));
  return out.join("") + escape(text.slice(offset));
}
