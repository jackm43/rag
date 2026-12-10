// Link fixing: social links get a reply with the hostname swapped to an embed-fixing proxy.
// Ported from unfurlbot; path and query are kept, only the host changes.
import { deleteMessage, guildAllowed, postLinks, suppressEmbeds } from "./discord.ts";
import type { Env } from "./index.ts";
import { MessageFlags } from "./lib/discord/rest.ts";

// Temporary: only this user's links are fixed. To open it to everyone, delete this constant and
// its check in `unfurl` (restore `message.author.bot`).
const UNFURL_USER_ID = "116163000339136518";

/** Platform hostnames (www./m./mobile. stripped) and the proxy each is rewritten to. */
const replacements = [
  { hosts: ["twitter.com", "x.com"], proxy: "fxtwitter.com" },
  { hosts: ["instagram.com"], proxy: "ddinstagram.com" },
];

const URL_PATTERN = /https?:\/\/\S+/gi;
const HOST_PREFIX = /^(?:www|m|mobile)\./i;
// Common share-tracking parameters, stripped from every rewritten link.
const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "igshid",
  "igsh",
  "si",
  "mc_cid",
  "mc_eid",
]);

/** Rewrite one URL to its proxy, or null when no rule matches. */
function fixUrl(raw: string) {
  // Links are often wrapped in punctuation: "(see https://x.com/...)".
  let url: URL;
  try {
    url = new URL(raw.replace(/[).,!?;:\]>]+$/, ""));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase().replace(HOST_PREFIX, "");
  const rule = replacements.find((candidate) => candidate.hosts.includes(host));
  if (!rule) return null;
  url.hostname = rule.proxy;
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  return url.toString();
}

// A standalone `!` right before a link opts it out, glued (`!https://…`) or spaced (`! https://…`,
// as phones insert when pasting); a bang ending a word ("nice! https://…") does not.
function optedOut(content: string, start: number) {
  if (content[start - 1] === "!") return true;
  let i = start - 1;
  while (content[i] === " ") i--;
  return content[i] === "!" && (i === 0 || /\s/.test(content[i - 1] ?? ""));
}

/** The fixed versions of a message's known links, deduped, in order. */
export function fixLinks(content: string) {
  const fixed = new Set<string>();
  for (const match of content.matchAll(URL_PATTERN)) {
    if (optedOut(content, match.index)) continue;
    const result = fixUrl(match[0]);
    if (result) fixed.add(result);
  }
  return [...fixed];
}

/** Link replies are the only bot messages sent with SUPPRESS_NOTIFICATIONS. */
export const isLinkReply = (message: any) => (message?.flags & MessageFlags.SUPPRESS_NOTIFICATIONS) !== 0;

/**
 * Reply to a new message with its fixed links and hide the original's broken embeds (needs
 * Manage Messages; without it both previews show). Returns the reply's ID, if one was posted.
 */
export async function unfurl(env: Env, message: any): Promise<string | null> {
  if (message.author.id !== UNFURL_USER_ID || !guildAllowed(env, message.guild_id)) return null;
  const links = fixLinks(message.content);
  if (!links.length) return null;
  const response = await postLinks(env, message.channel_id, links.join("\n"), message.id);
  if (!response.ok) {
    console.warn(`unfurl_post_failed status=${response.status}`);
    return null;
  }
  const reply: any = await response.json();
  const suppressed = await suppressEmbeds(env, message.channel_id, message.id).catch(() => null);
  await suppressed?.body?.cancel();
  return reply.id;
}

/** Delete a link reply; one that is already gone is fine. */
export async function dropLinkReply(env: Env, channelId: string, replyId: string) {
  const response = await deleteMessage(env, channelId, replyId);
  await response.body?.cancel();
  if (!response.ok && response.status !== 404) console.warn(`unfurl_delete_failed status=${response.status}`);
}
