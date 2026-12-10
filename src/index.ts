// Worker entrypoint: Discord interactions, operator gateway controls, and the cron watchdog.
// `Env` is generated from cloudflare.config.ts (`cf workers types`, run by `pnpm run typecheck`).
import type { APIChatInputApplicationCommandInteraction } from "discord-api-types/v10";
import { dispatch, isSlow } from "./commands.ts";
import { reply, replyPayload } from "./discord.ts";
import { DiscordGateway, gateway } from "./gateway.ts";
import { Handlers } from "./handlers.ts";
import { InteractionResponseTypes, InteractionTypes, readInteraction } from "./lib/discord/interactions.ts";

// Discord drops an interaction without a response within 3 s; leave room for the trip back.
const INLINE_MS = 2000;

// Handlers is reached only over loopback RPC from the gateway object (`ctx.exports`).
export { DiscordGateway, Handlers };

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

  // Every minute: a fresh or reset gateway object starts within a minute of a deploy.
  async scheduled(controller, env) {
    try {
      await gateway(env).cron();
    } catch {
      console.error("gateway_cron_failed");
    }
    // Hourly: expired /rag bans are never read again.
    if (new Date(controller.scheduledTime).getUTCMinutes() === 0) {
      try {
        await env.DB.prepare("DELETE FROM rag_command_bans WHERE expires_at <= ?").bind(new Date().toISOString()).run();
      } catch {
        console.warn("ban_cleanup_failed");
      }
    }
  },
} satisfies ExportedHandler<Env>;

async function interactions(request: Request, env: Env, ctx: ExecutionContext) {
  const interaction = await readInteraction(request, env.DISCORD_PUBLIC_KEY);
  if (interaction === 401) console.warn("interaction_signature_denied");
  if (interaction === 400) console.warn("interaction_body_unparseable");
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
      // Defer now and hand the command to the gateway object, which runs it through Handlers and
      // keeps the call open past this request's 30 s waitUntil window; if the handoff fails, run
      // it here instead.
      ctx.waitUntil(
        gateway(env)
          .runCommand(command)
          .catch(() => {
            console.error("command_handoff_failed");
            return dispatch(env, command);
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
 * defers instead, and its reply then edits the deferred response.
 */
function answer(env: Env, interaction: APIChatInputApplicationCommandInteraction, ctx: ExecutionContext) {
  return new Promise<Response>((resolve) => {
    let open = true;
    const respond = (body: object) => {
      open = false;
      clearTimeout(timer);
      resolve(Response.json(body));
    };
    const deferred = { type: InteractionResponseTypes.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE };
    const timer = setTimeout(() => respond(deferred), INLINE_MS);
    const run = dispatch(env, interaction, async (content, options = {}) => {
      if (!open || options.files?.length) return reply(interaction, content, options);
      const data = replyPayload(content, options.users);
      respond({ type: InteractionResponseTypes.CHANNEL_MESSAGE_WITH_SOURCE, data });
      return true;
    });
    ctx.waitUntil(run.finally(() => open && respond(deferred)));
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
