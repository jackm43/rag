// Worker entrypoint: Discord interactions, operator gateway controls, and the cron watchdog.
// `Env` is generated from cloudflare.config.ts (`cf workers types`, run by `pnpm run typecheck`).
import type { APIChatInputApplicationCommandInteraction } from "discord-api-types/v10";
import { errorType } from "./ai.ts";
import { dispatch, isSlow } from "./commands.ts";
import { reply, replyPayload } from "./discord.ts";
import { DiscordGateway, gateway } from "./gateway.ts";
import { consume, enqueue, type Job } from "./jobs.ts";
import { InteractionResponseTypes, InteractionTypes, readInteraction } from "./lib/discord/interactions.ts";

// Discord drops an interaction without a response within 3 s; leave room for the trip back.
const INLINE_MS = 2000;
// A webhook edit only works once Discord has the response, which is still on its way when this
// Worker resolves it; edits wait this long after the response.
const EDIT_AFTER_MS = 1000;

export { DiscordGateway };

type Stub = ReturnType<typeof gateway>;
const controls: Record<string, (stub: Stub) => Promise<unknown>> = {
  "POST /gateway/start": (stub) => stub.start(),
  "POST /gateway/stop": (stub) => stub.stop(),
  "GET /gateway/health": (stub) => stub.health(),
};

export default {
  async fetch(request, env, ctx) {
    const route = `${request.method} ${new URL(request.url).pathname}`;
    if (route === "POST /interactions") return interactions(request, env, ctx);
    const control = controls[route];
    if (!control) return new Response(null, { status: 404 });
    const denied = authorize(request.headers.get("authorization"), env.GATEWAY_CONTROL_TOKEN);
    if (denied) {
      console.warn(`gateway_control_denied status=${denied}`);
      return new Response(null, { status: denied });
    }
    return Response.json(await control(gateway(env)));
  },

  // The jobs queue: link reply deletes and slow commands, one job per invocation.
  queue: consume,

  // Every minute: a fresh or reset gateway object starts within a minute of a deploy.
  async scheduled(controller, env) {
    try {
      await gateway(env).cron();
    } catch {
      console.error("gateway_cron_failed");
    }
    // Hourly: expired /rag bans are never read again, and a job is never redelivered after a day.
    if (new Date(controller.scheduledTime).getUTCMinutes() === 0) {
      const now = Date.now();
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM rag_command_bans WHERE expires_at <= ?").bind(new Date(now).toISOString()),
          env.DB.prepare("DELETE FROM job_claims WHERE claimed_at < ?").bind(new Date(now - 86_400_000).toISOString()),
        ]);
      } catch {
        console.warn("d1_cleanup_failed");
      }
    }
  },
} satisfies ExportedHandler<Env, Job>;

async function interactions(request: Request, env: Env, ctx: ExecutionContext) {
  const interaction = await readInteraction(request, env.DISCORD_PUBLIC_KEY);
  if (interaction === 401) console.warn("interaction_signature_denied");
  if (interaction === 400) console.warn("interaction_body_unparseable");
  if (interaction === 413) console.warn("interaction_body_too_large");
  if (typeof interaction === "number") return new Response(null, { status: interaction });
  // A free nudge: an authenticated interaction means Discord can reach us, so make sure the
  // gateway is up too. A no-op when it is connected, stopped or reconnecting.
  ctx.waitUntil(gateway(env).ensureConnected().catch(() => console.warn("gateway_nudge_failed")));
  switch (interaction.type) {
    case InteractionTypes.PING:
      return Response.json({ type: InteractionResponseTypes.PONG });
    case InteractionTypes.APPLICATION_COMMAND: {
      // Ragbot registers only chat input commands.
      const command = interaction as APIChatInputApplicationCommandInteraction;
      if (!isSlow(command)) return answer(env, command, ctx);
      // Defer now and queue the command: a consumer invocation has 15 minutes, past this
      // request's 30 s waitUntil window. A failed send is not retried (it may have been
      // delivered); the deferred reply says so instead.
      ctx.waitUntil(
        enqueue(env, { kind: "command", interaction: command }).catch(async (caught) => {
          console.error(`job_enqueue_failed kind=command error_type=${errorType(caught)}`);
          await reply(command, "Could not start that command. Try again.").catch(() => false);
        }),
      );
      return Response.json({ type: InteractionResponseTypes.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
    }
    default:
      return new Response(null, { status: 400 });
  }
}

/**
 * Run a command here and send its first reply as the interaction response, which skips the
 * "thinking" state and a webhook edit. A command still running near Discord's 3 s deadline
 * defers instead. Later replies, and replies with files (which need a webhook upload), edit the
 * response once Discord has had time to receive it.
 */
function answer(env: Env, interaction: APIChatInputApplicationCommandInteraction, ctx: ExecutionContext) {
  return new Promise<Response>((resolve) => {
    let respondedAt: number | null = null;
    const respond = (body: object) => {
      respondedAt = Date.now();
      clearTimeout(timer);
      resolve(Response.json(body));
    };
    const deferred = { type: InteractionResponseTypes.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE };
    const timer = setTimeout(() => respond(deferred), INLINE_MS);
    const run = dispatch(env, interaction, async (content, options = {}) => {
      if (respondedAt === null && !options.files?.length) {
        respond({ type: InteractionResponseTypes.CHANNEL_MESSAGE_WITH_SOURCE, data: replyPayload(content, options.users) });
        return true;
      }
      if (respondedAt === null) respond(deferred);
      const wait = respondedAt! + EDIT_AFTER_MS - Date.now();
      if (wait > 0) await new Promise((resume) => setTimeout(resume, wait));
      return reply(interaction, content, options);
    });
    ctx.waitUntil(run.finally(() => respondedAt === null && respond(deferred)));
  });
}

// Operator routes take `Authorization: Bearer <GATEWAY_CONTROL_TOKEN>` and fail closed:
// missing credentials are 401 and a wrong token is 403.
function authorize(authorization: string | null, token: string) {
  if (!token || !authorization) return 401;
  const [scheme, ...rest] = authorization.split(" ");
  const presented = rest.join(" ");
  if (scheme.toLowerCase() !== "bearer" || !presented) return 401;
  const encoder = new TextEncoder();
  const [given, expected] = [encoder.encode(presented), encoder.encode(token)];
  return given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected)
    ? null
    : 403;
}
