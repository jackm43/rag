// Ragbot's model calls through the AI binding: chat with the picture tool, and /bicture images.
import { chatRequest, chatResponse, imageOutput, rejectsSampling, type Tool } from "./lib/ai.ts";
import { truncate, type Attachment } from "./lib/discord/messages.ts";
import { readMedia } from "./lib/media.ts";
import type { Settings } from "./settings.ts";

export type Attribution = { kind: string; userId: string; username: string; channelId: string; messageId: string };

/** Run a model, tagging AI Gateway logs (at most five metadata entries) with who asked. */
function runModel(
  env: Env,
  model: string,
  inputs: Record<string, unknown>,
  gatewayId: string | undefined,
  attribution: Attribution,
  revision: string,
): Promise<any> {
  if (!gatewayId) return env.AI.run(model, inputs);
  const metadata = {
    ragbot_kind: attribution.kind,
    discord_user_id: attribution.userId,
    discord_channel_id: attribution.channelId,
    discord_message_id: attribution.messageId,
    ragbot_settings_revision: revision,
  };
  return env.AI.run(model, inputs, { gateway: { id: gatewayId, metadata } });
}

/** Lets a chat model post a generated picture instead of only text. */
export const PICTURE_TOOL: Tool = {
  name: "create_picture",
  description:
    "Generate an image and post it with your reply. Call it only when the latest message explicitly asks you to make, draw, show or picture something. Never call it for greetings, chat or questions. If you are unsure, do not call it.",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Only a visual description of the image to generate, with no reasoning or notes.",
      },
    },
    required: ["prompt"],
  },
};

export async function chat(env: Env, settings: Settings, messages: object[], attribution: Attribution, tools: Tool[] = []) {
  const { chat } = settings;
  const body = chatRequest(chat.apiFormat, messages, {
    tools,
    reasoningEffort: chat.reasoningEffort,
    temperature: chat.temperatureSupported && !rejectsSampling(chat.model) ? chat.temperature : undefined,
  });
  const payload = await runModel(env, chat.model, body, chat.gatewayId, attribution, settings.revision);
  return chatResponse(payload, chat.model);
}

/** Generate an image with the active profile in the saved image settings. */
export async function generateImage(env: Env, settings: Settings, prompt: string, attribution: Attribution) {
  const startedAt = Date.now();
  const profile = settings.image.profiles[settings.image.activeProfile];
  const inputs = { ...profile.parameters, prompt };
  const result = await runModel(env, profile.model, inputs, profile.gatewayId, attribution, settings.revision);
  const { type, data } = await readMedia(imageOutput(result), "image/jpeg");
  const mime = type.split(";")[0].trim();
  const extension = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const file: Attachment = { name: `bicture.${extension}`, type, data };
  return { model: profile.model, file, ms: Date.now() - startedAt };
}

export const pictureCaption = (prompt: string) => (prompt.length <= 300 ? prompt : `${truncate(prompt, 299)}...`);

/** Third-party errors can carry credential-bearing URLs or payloads; only their type is kept. */
export const errorType = (caught: unknown) => (caught instanceof Error ? caught.name : "Error");

export type AiRecord = {
  source: Attribution;
  prompt: string;
  model: string;
  startedAt: number;
  error: string | null;
  response?: string | null;
  aiMs?: number | null;
  revision?: string;
  usage?: Partial<ReturnType<typeof chatResponse>["usage"]>;
};

/**
 * Record one AI request (a chat reply, a chat picture or /bicture) in D1 for analytics and prompt
 * history, and log its numbers as one structured line for Workers Logs, without message text.
 */
export async function recordInteraction(env: Env, row: AiRecord) {
  const { source, usage = {} } = row;
  const status = row.error ? "error" : "ok";
  const totalMs = Date.now() - row.startedAt;
  console.log(
    JSON.stringify({
      event: "ai_interaction",
      kind: source.kind,
      model: row.model,
      status,
      error_type: row.error,
      ai_ms: row.aiMs ?? null,
      total_ms: totalMs,
      settings_revision: row.revision ?? null,
      prompt_tokens: usage.prompt ?? null,
      completion_tokens: usage.completion ?? null,
      reasoning_tokens: usage.reasoning ?? null,
      cached_tokens: usage.cached ?? null,
    }),
  );
  try {
    await env.DB.prepare(
      "INSERT INTO rag_ai_interactions (kind, channel_id, message_id, requester_user_id, requester_username, prompt, response_text, model, ai_duration_ms, total_duration_ms, status, error_message, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cached_tokens, settings_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(
        source.kind,
        source.channelId,
        source.messageId,
        source.userId,
        source.username,
        row.prompt,
        row.response ?? null,
        row.model,
        row.aiMs ?? null,
        totalMs,
        status,
        row.error,
        usage.prompt ?? null,
        usage.completion ?? null,
        usage.total ?? null,
        usage.reasoning ?? null,
        usage.cached ?? null,
        row.revision ?? null,
      )
      .run();
  } catch {
    console.warn("interaction_record_failed");
  }
}
