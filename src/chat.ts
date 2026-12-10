// Mentions of Ragbot and replies to it: explicit reply context in, one AI reply out.
import type { APIMessage, GatewayMessageCreateDispatchData, MessageType } from "discord-api-types/v10";
import { chat, errorType, generateImage, PICTURE_TOOL, recordInteraction, type Attribution, type AiRecord } from "./ai.ts";
import { botRoles, getMessage, postReply, sendTyping } from "./discord.ts";
import type { ToolCall } from "./lib/ai.ts";
import { displayName, MENTION, MessageFlags, truncate } from "./lib/discord/messages.ts";
import { loadSettings, type Settings } from "./settings.ts";
import { isLinkReply } from "./unfurl.ts";

// The model alone picks pictures too eagerly (a greeting, a pun), so only offer the tool when the
// message itself asks for an image.
const PICTURE_REQUEST =
  /\b(?:draw|drawing|sketch|paint|picture|pic|pics|image|images|photo|photos|selfie|portrait|meme|wallpaper|illustrat\w*|render|generate|bicture|show me)\b/i;
// Said when the answer fails before anything was posted, so a mention never goes unanswered.
const FAILURE_REPLY = "couldn't come up with anything. try again in a sec.";
// Slash command responses; discord-api-types is type-only, so the value is mirrored here.
const CHAT_INPUT_COMMAND = 20 satisfies MessageType;

type Message = GatewayMessageCreateDispatchData | APIMessage;
type Job = {
  attribution: Attribution;
  prompt: string;
  botUserId: string;
  // The bot's user and application IDs and any of its roles the message mentions; dropped from text.
  self: Set<string>;
  replyId?: string;
  replyChannel: string;
  source: Message;
};

/**
 * A cheap, synchronous pre-check: could this message address Ragbot? Only replies and messages
 * with a mention qualify; `handleMessage` decides for real.
 */
export const mayAddress = (message: GatewayMessageCreateDispatchData) =>
  Boolean(message.message_reference || message.mentions.length || message.mention_roles.length || message.content.includes("<@"));

/**
 * A synchronous check that this message certainly addresses Ragbot: it mentions the bot's user or
 * application, or replies to one of its messages in the same channel, and has text left once the
 * mentions are gone. Role mentions need a lookup, so `handleMessage` alone decides those.
 */
export function certainlyAddresses(message: GatewayMessageCreateDispatchData, botUserId: string | null, applicationId: string) {
  if (!botUserId || !message.content.replace(MENTION, " ").trim()) return false;
  const self = [botUserId, applicationId];
  const mentioned =
    message.mentions.some((user) => self.includes(user.id)) ||
    [...message.content.matchAll(MENTION)].some(([, marker, id]) => marker !== "&" && self.includes(id));
  const referenced = message.referenced_message;
  const sameChannel = (message.message_reference?.channel_id ?? message.channel_id) === message.channel_id;
  return mentioned || (sameChannel && referenced?.author.id === botUserId && !isLinkReply(referenced));
}

/** Handle a gateway MESSAGE_CREATE; only mentions of the bot and replies to it are answered. */
export async function handleMessage(env: Env, message: GatewayMessageCreateDispatchData, botUserId: string | null) {
  if (!botUserId || !message.content.replace(MENTION, " ").trim()) return;
  const startedAt = Date.now();
  let job: Job | null;
  try {
    job = await resolve(env, message, botUserId);
  } catch {
    console.error("gateway_message_resolve_failed");
    return;
  }
  if (job) await answer(env, job, startedAt);
}

async function resolve(env: Env, message: GatewayMessageCreateDispatchData, botUserId: string): Promise<Job | null> {
  const channelId = message.channel_id;
  const replyId = message.message_reference?.message_id;
  const replyChannel = message.message_reference?.channel_id ?? channelId;
  let referenced = message.referenced_message;
  if (replyId && replyChannel === channelId && referenced == null) {
    try {
      referenced = await getMessage(env, channelId, replyId);
    } catch {
      console.warn("reply_context_fetch_failed");
    }
    message = { ...message, referenced_message: referenced };
  }
  // Replies to Ragbot count even when the author switched Discord's reply ping off.
  // Replies to a link reply discuss the link, not Ragbot.
  const replyingToBot = replyChannel === channelId && referenced?.author.id === botUserId && !isLinkReply(referenced);
  const users = new Set(message.mentions.map((user) => user.id));
  const roles = new Set(message.mention_roles);
  for (const [, marker, id] of truncate(message.content, 4000).matchAll(MENTION)) {
    (marker === "&" ? roles : users).add(id);
  }
  const self = new Set([botUserId, env.DISCORD_APPLICATION_ID]);
  let mentioned = users.has(botUserId) || users.has(env.DISCORD_APPLICATION_ID);
  if (roles.size && message.guild_id) {
    for (const role of await botRoles(env, message.guild_id, botUserId)) {
      if (!roles.has(role)) continue;
      self.add(role);
      mentioned = true;
    }
  }
  if (!replyingToBot && !mentioned) return null;
  const prompt = messageText(message, self);
  if (!prompt) return null;
  return {
    attribution: {
      kind: "channel_reply",
      userId: message.author.id,
      username: displayName(message.author, message.member?.nick),
      channelId,
      messageId: message.id,
    },
    prompt,
    botUserId,
    self,
    replyId,
    replyChannel,
    source: message,
  };
}

// Speaker names replace mentions; attachment labels name files without claiming their contents.
function messageText(message: Message, self: Set<string>) {
  const names = new Map(message.mentions.map((user) => [user.id, displayName(user)]));
  const text = message.content
    .replace(MENTION, (_: string, marker: string, id: string) =>
      self.has(id) ? "" : (names.get(id) ?? (marker === "&" ? "[role]" : "[user]")),
    )
    .trim();
  const attachments = message.attachments.slice(0, 5).map((file) => `[attachment: ${file.filename}; contents not provided]`);
  return truncate([text, ...attachments].filter(Boolean).join("\n"), 4000);
}

/** Slash command results and link replies are Ragbot's messages, but not conversation. */
const isCommandResult = (message: APIMessage) =>
  message.interaction_metadata != null || message.type === CHAT_INPUT_COMMAND || isLinkReply(message);

/** Follow the explicit reply chain only; never widen a request to nearby channel chatter. */
async function conversation(env: Env, job: Job, historyLimit: number) {
  const { attribution } = job;
  const chain: APIMessage[] = [];
  const seen = new Set([attribution.messageId]);
  let referenceId = job.replyId;
  let channelId = job.replyChannel;
  let embedded = job.source.referenced_message;
  for (let i = 0; i < historyLimit; i++) {
    if (!referenceId || seen.has(referenceId) || channelId !== attribution.channelId) break;
    seen.add(referenceId);
    let referenced = embedded?.id === referenceId ? embedded : null;
    if (!referenced) {
      try {
        referenced = await getMessage(env, channelId, referenceId);
      } catch {
        console.warn("reply_context_fetch_failed");
        break;
      }
    }
    // A deleted or unavailable ancestor ends the chain; the request is still answered.
    if (referenced?.id !== referenceId || referenced.channel_id !== attribution.channelId) break;
    chain.push(referenced);
    embedded = referenced.referenced_message;
    referenceId = referenced.message_reference?.message_id;
    channelId = referenced.message_reference?.channel_id ?? attribution.channelId;
  }
  const ordered = chain.reverse();
  // Fetched messages carry no member; gateway ones may.
  const nick = (message: Message) => ("member" in message ? message.member?.nick : null);
  const names = new Map(ordered.map((message) => [message.author.id, displayName(message.author, nick(message))]));
  names.set(attribution.userId, attribution.username);
  const messages = [];
  for (const message of ordered) {
    const content = messageText(message, job.self);
    if (!content) continue;
    if (message.author.id !== job.botUserId) {
      messages.push({ role: "user", content: `${names.get(message.author.id)}: ${content}` });
    } else if (!isCommandResult(message)) {
      messages.push({ role: "assistant", content });
    }
  }
  messages.push({ role: "user", content: `${attribution.username}: ${job.prompt}` });
  return messages;
}

/** Run the model's first create_picture call, if any. A failed picture becomes the reply text. */
async function createPicture(env: Env, settings: Settings, calls: ToolCall[], attribution: Attribution) {
  const call = calls.find((candidate) => candidate.name === PICTURE_TOOL.name);
  const prompt = typeof call?.args.prompt === "string" ? truncate(call.args.prompt.trim(), 2000) : "";
  if (!prompt) return null;
  // Recorded apart from /bicture (`kind = 'bicture'`) and from the text reply (`channel_reply`).
  const source = { ...attribution, kind: "chat_picture" };
  const row: AiRecord = { source, prompt, model: "unknown", startedAt: Date.now(), error: null, revision: settings.revision };
  try {
    const image = await generateImage(env, settings, prompt, source);
    row.model = image.model;
    row.aiMs = image.ms;
    return { caption: "", files: [image.file] };
  } catch (caught) {
    row.error = errorType(caught);
    console.error(`picture_tool_failed error_type=${row.error}`);
    return { caption: "Could not generate that image. Try a different prompt.", files: [] };
  } finally {
    await recordInteraction(env, row);
  }
}

/** Keep the typing indicator up until the returned stop function is called. */
function keepTyping(env: Env, channelId: string) {
  const send = () =>
    sendTyping(env, channelId).then(
      (response) => response.body?.cancel(),
      () => console.warn("typing_indicator_failed"),
    );
  send();
  const timer = setInterval(send, 8000);
  return () => clearInterval(timer);
}

// The date grounds "today" and recency questions; it goes last so the prompt prefix stays cacheable.
const systemPrompt = (settings: Settings) =>
  `${settings.chat.prompt.trim()}\n\nToday is ${new Date().toISOString().slice(0, 10)} (UTC).`;

async function answer(env: Env, job: Job, startedAt: number) {
  const { attribution } = job;
  const row: AiRecord = { source: attribution, prompt: job.prompt, model: "unknown", startedAt, error: null };
  // Set right before the reply POST, which is never repeated: an ambiguous failure could double-post.
  let posting = false;
  const stopTyping = keepTyping(env, attribution.channelId);
  try {
    const settings = await loadSettings(env.DB);
    row.revision = settings.revision;
    const messages = await conversation(env, job, settings.chat.historyLimit);
    const system = { role: "system", content: systemPrompt(settings) };
    const tools = PICTURE_REQUEST.test(job.prompt) ? [PICTURE_TOOL] : [];
    const aiStart = Date.now();
    const result = await chat(env, settings, [system, ...messages], attribution, tools);
    // The chat model's time only; a picture is recorded with its own duration.
    row.aiMs = Date.now() - aiStart;
    row.model = result.model;
    row.usage = result.usage;
    const picture = await createPicture(env, settings, result.toolCalls, attribution);
    // Keep the model's text and formatting; only enforce the length limit and an empty fallback.
    // A failed picture says so instead of the model's text, which may promise an image.
    if (picture && !picture.files.length) row.response = picture.caption;
    else if (result.content.trim()) row.response = truncate(result.content, 1900);
    // The picture prompt is the model's working text, so a picture with no reply text posts alone.
    else row.response = picture ? "" : "I could not generate a response.";
    stopTyping();
    posting = true;
    const response = await postReply(env, attribution.channelId, row.response, attribution.messageId, {
      flags: MessageFlags.SUPPRESS_EMBEDS,
      files: picture?.files,
    });
    await response.body?.cancel();
    if (!response.ok) {
      row.error = "DiscordPostRejected";
      console.warn(`ai_reply_rejected status=${response.status}`);
    }
  } catch (caught) {
    row.error = errorType(caught);
    console.error(`ai_job_failed error_type=${row.error}`);
    stopTyping();
    if (!posting) await notifyFailure(env, attribution);
  }
  await recordInteraction(env, row);
}

async function notifyFailure(env: Env, attribution: Attribution) {
  try {
    const response = await postReply(env, attribution.channelId, FAILURE_REPLY, attribution.messageId, { flags: MessageFlags.SUPPRESS_EMBEDS });
    await response.body?.cancel();
  } catch {
    console.warn("ai_failure_notice_failed");
  }
}
