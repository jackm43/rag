// Mentions of Ragbot and replies to it: explicit reply context in, one AI reply out.
import type { APIMessage, GatewayMessageCreateDispatchData, MessageType } from "discord-api-types/v10";
import { chat, generateImage, PICTURE_TOOL, recordPicture, type Attribution } from "./ai.ts";
import { botRoles, getMessage, postReply, sendTyping } from "./discord.ts";
import type { ToolCall } from "./lib/ai.ts";
import { displayName, MENTION, MessageFlags, truncate } from "./lib/discord/messages.ts";
import { loadSettings, type Settings } from "./settings.ts";
import { isLinkReply } from "./unfurl.ts";

// The model alone picks pictures too eagerly (a greeting, a pun), so only offer the tool when the
// message itself asks for an image.
const PICTURE_REQUEST = /\b(?:draw|drawing|sketch|paint|picture|pic|pics|image|images|photo|photos|illustrat\w*|render|bicture)\b/i;
// Slash command responses; discord-api-types is type-only, so the value is mirrored here.
const CHAT_INPUT_COMMAND = 20 satisfies MessageType;

type Message = GatewayMessageCreateDispatchData | APIMessage;
type Job = {
  attribution: Attribution;
  prompt: string;
  botUserId: string;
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
  let mentioned = users.has(botUserId) || users.has(env.DISCORD_APPLICATION_ID);
  if (!replyingToBot && !mentioned && roles.size && message.guild_id) {
    mentioned = (await botRoles(env, message.guild_id, botUserId)).some((role) => roles.has(role));
  }
  if (!replyingToBot && !mentioned) return null;
  const prompt = messageText(message, botUserId);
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
    replyId,
    replyChannel,
    source: message,
  };
}

// Speaker names replace mentions; attachment labels name files without claiming their contents.
function messageText(message: Message, botUserId: string) {
  const names = new Map(message.mentions.map((user) => [user.id, displayName(user)]));
  const text = message.content
    .replace(MENTION, (_: string, marker: string, id: string) =>
      id === botUserId ? "" : (names.get(id) ?? (marker === "&" ? "[role]" : "[user]")),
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
    const content = messageText(message, job.botUserId);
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
  const startedAt = Date.now();
  let model = "unknown";
  try {
    const image = await generateImage(env, settings, prompt, source);
    model = image.model;
    await recordPicture(env, source, prompt, model, startedAt, null);
    return { caption: "", files: [image.file] };
  } catch (caught) {
    const error = caught instanceof Error ? caught.name : "Error";
    console.error(`picture_tool_failed error_type=${error}`);
    await recordPicture(env, source, prompt, model, startedAt, error);
    return { caption: "Could not generate that image. Try a different prompt.", files: [] };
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

async function answer(env: Env, job: Job, startedAt: number) {
  const { attribution } = job;
  let model = "unknown";
  let status = "ok";
  let error: string | null = null;
  let responseText: string | null = null;
  let aiDuration: number | null = null;
  let usage: Record<string, number | null> = {};
  const stopTyping = keepTyping(env, attribution.channelId);
  try {
    const settings = await loadSettings(env.DB);
    const messages = await conversation(env, job, settings.chat.historyLimit);
    const system = { role: "system", content: settings.chat.prompt.trim() };
    const tools = PICTURE_REQUEST.test(job.prompt) ? [PICTURE_TOOL] : [];
    const aiStart = Date.now();
    const result = await chat(env, settings, [system, ...messages], attribution, tools);
    // The chat model's time only; a picture is recorded with its own duration.
    aiDuration = Date.now() - aiStart;
    ({ model, usage } = result);
    const picture = await createPicture(env, settings, result.toolCalls, attribution);
    // Keep the model's text and formatting; only enforce the length limit and an empty fallback.
    // A failed picture says so instead of the model's text, which may promise an image.
    if (picture && !picture.files.length) responseText = picture.caption;
    else if (result.content.trim()) responseText = truncate(result.content, 1900);
    // The picture prompt is the model's working text, so a picture with no reply text posts alone.
    else responseText = picture ? "" : "I could not generate a response.";
    stopTyping();
    const response = await postReply(env, attribution.channelId, responseText, attribution.messageId, {
      flags: MessageFlags.SUPPRESS_EMBEDS,
      files: picture?.files,
    });
    if (!response.ok) throw new Error(`discord_channel_post_failed_${response.status}`);
  } catch (caught) {
    status = "error";
    // Third-party errors can contain credential-bearing URLs or payloads; record only the type.
    error = caught instanceof Error ? caught.name : "Error";
    console.error(`ai_job_failed error_type=${error}`);
  } finally {
    stopTyping();
  }
  try {
    await env.DB.prepare(
      "INSERT INTO rag_ai_interactions (kind, channel_id, message_id, requester_user_id, requester_username, prompt, response_text, model, ai_duration_ms, total_duration_ms, status, error_message, prompt_tokens, completion_tokens, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(
        attribution.kind,
        attribution.channelId,
        attribution.messageId,
        attribution.userId,
        attribution.username,
        job.prompt,
        responseText,
        model,
        aiDuration,
        Date.now() - startedAt,
        status,
        error,
        usage.prompt ?? null,
        usage.completion ?? null,
        usage.total ?? null,
      )
      .run();
  } catch {
    console.warn("interaction_record_failed");
  }
}
