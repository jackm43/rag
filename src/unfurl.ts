// Link fixing: social links get a reply with the hostname swapped to an embed-fixing proxy.
// Ported from unfurlbot; the path is kept and the query dropped.
import type { APIMessage, GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import { deleteMessage, postReply, suppressEmbeds } from "./discord.ts";
import { MessageFlags } from "./lib/discord/messages.ts";

/**
 * Platforms by name (what `/unfurl` toggles): hostnames (www./m./mobile. stripped) and the proxy
 * each is rewritten to.
 */
export const replacements = [
  { name: "x", label: "X / Twitter", hosts: ["twitter.com", "x.com"], proxy: "fxtwitter.com" },
  // ddinstagram.com no longer resolves. eeinstagram.com (InstaFix) is also known to work.
  { name: "instagram", label: "Instagram", hosts: ["instagram.com"], proxy: "oginstagram.com" },
];

const URL_PATTERN = /https?:\/\/\S+/gi;
const SPOILER = /\|\|[\s\S]*?\|\|/g;
const HOST_PREFIX = /^(?:www|m|mobile)\./i;

/** Rewrite one URL to its proxy, or null when no enabled rule matches. */
function fixUrl(raw: string, disabled: ReadonlySet<string>) {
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
  if (!rule || disabled.has(rule.name)) return null;
  url.hostname = rule.proxy;
  // Share links carry tracking queries with random names (`?cnvx=…`, `?a=…&s=46`); post URLs
  // need none, so the whole query goes.
  url.search = "";
  return url.toString();
}

// A standalone `!` right before a link opts it out, glued (`!https://…`) or spaced (`! https://…`,
// as phones insert when pasting); a bang ending a word ("nice! https://…") does not. So does
// `<https://…>`, Discord's own way to hide a link's preview.
function optedOut(content: string, start: number) {
  if (content[start - 1] === "!" || content[start - 1] === "<") return true;
  let i = start - 1;
  while (content[i] === " ") i--;
  return content[i] === "!" && (i === 0 || /\s/.test(content[i - 1] ?? ""));
}

/**
 * The fixed versions of a message's known links, deduped, in order. Spoilered links and links to
 * `disabled` platforms are left alone.
 */
export function fixLinks(content: string, disabled: ReadonlySet<string> = new Set()) {
  // Blank spoilers out without moving anything, so match positions still index `content`.
  const visible = content.replace(SPOILER, (spoiler) => " ".repeat(spoiler.length));
  const fixed = new Set<string>();
  for (const match of visible.matchAll(URL_PATTERN)) {
    if (optedOut(visible, match.index)) continue;
    const result = fixUrl(match[0], disabled);
    if (result) fixed.add(result);
  }
  return [...fixed];
}

/** Link replies are the only bot messages sent with SUPPRESS_NOTIFICATIONS. */
export const isLinkReply = (message: Pick<APIMessage, "flags"> | null | undefined) =>
  ((message?.flags ?? 0) & MessageFlags.SUPPRESS_NOTIFICATIONS) !== 0;

/**
 * Whether a new message from an allowed guild has links any platform could fix. Disabled
 * platforms live in D1, so the handler checks them.
 */
export const wantsUnfurl = (message: GatewayMessageCreateDispatchData) => fixLinks(message.content).length > 0;

/** Platforms turned off with `/unfurl`; every other platform is fixed. */
async function disabledPlatforms(env: Env) {
  const { results } = await env.DB.prepare("SELECT platform FROM unfurl_disabled_platforms").all<{ platform: string }>();
  return new Set(results.map((row) => row.platform));
}

/**
 * Reply to a new message with its fixed links and hide the original's broken embeds (needs
 * Manage Messages; without it both previews show). Returns the reply's ID, if one was posted.
 */
export async function unfurl(env: Env, message: GatewayMessageCreateDispatchData): Promise<string | null> {
  const links = fixLinks(message.content, await disabledPlatforms(env));
  if (!links.length) return null;
  const response = await postReply(env, message.channel_id, links.join("\n"), message.id, {
    flags: MessageFlags.SUPPRESS_NOTIFICATIONS,
  });
  if (!response.ok) {
    console.warn(`unfurl_post_failed status=${response.status}`);
    return null;
  }
  const reply: APIMessage = await response.json();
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
