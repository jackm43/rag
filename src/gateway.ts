// One Durable Object holds Ragbot's Discord gateway session. It filters and claims events and
// relays them to the Worker's `Handlers` entrypoint, which runs all Ragbot logic.
import { DurableObject } from "cloudflare:workers";
import type { GatewayMessageCreateDispatchData, GatewayMessageUpdateDispatchData } from "discord-api-types/v10";
import { errorType } from "./ai.ts";
import { mayAddress } from "./chat.ts";
import { guildAllowed } from "./discord.ts";
import type { Handlers } from "./handlers.ts";
import { GatewayConnection, Intents, type Session } from "./lib/discord/gateway.ts";
import { fixLinks, wantsUnfurl } from "./unfurl.ts";

const WATCHDOG_MS = 60_000;
const MARKER_TTL_MS = 86_400_000;
// Cron retries after a fatal error at most this often, so a bad intent or shard setting cannot
// spend the daily IDENTIFY budget.
const FATAL_RETRY_MS = 15 * 60_000;

/** The singleton stub. The name and storage keys are shared with the deployed object. */
export const gateway = (env: Env) =>
  (env.DISCORD_GATEWAY as DurableObjectNamespace<DiscordGateway>).getByName("discord-gateway-v2");

/** Why Discord refused the gateway, such as `close_4004` or `gateway_bot_401`, and when. */
type Fatal = { at: number; reason: string };

/**
 * The gateway runs unless an operator stopped it (`gatewayStopped`, which persists until
 * `/gateway/start`) or Discord refused it (`gatewayFatal`, cleared by `/gateway/start` or by cron
 * after FATAL_RETRY_MS). Empty storage means run, so a fresh deploy connects on the first wake.
 */
export class DiscordGateway extends DurableObject<Env> {
  private readonly connection: GatewayConnection;
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.connection = new GatewayConnection({
      token: env.DISCORD_BOT_TOKEN,
      intents: Intents.GUILD_MESSAGES | Intents.DIRECT_MESSAGES | Intents.MESSAGE_CONTENT,
      saveSession: async (session) => {
        if (session) await ctx.storage.put("gatewaySession", session);
        else await ctx.storage.delete("gatewaySession");
      },
      dispatch: (type, data) => {
        if (type === "MESSAGE_CREATE") this.onMessageCreate(data);
        else if (type === "MESSAGE_UPDATE") this.onMessageUpdate(data);
        else if (type === "MESSAGE_DELETE") this.dropLinkReply(data.id);
      },
      fatal: async (reason) => {
        await ctx.storage.put<Fatal>("gatewayFatal", { at: Date.now(), reason });
        await ctx.storage.deleteAlarm();
      },
      background: (task) => this.background(task),
    });
    ctx.blockConcurrencyWhile(() => this.restore());
  }

  // A restarted object resumes the stored session; Discord replays the events it missed.
  private async restore() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS processed_messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS processed_messages_at ON processed_messages (at);
      CREATE TABLE IF NOT EXISTS link_replies (
        message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, reply_id TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS link_replies_at ON link_replies (at);
    `);
    const session = await this.ctx.storage.get<Session>("gatewaySession");
    if (session) this.connection.restore(session);
    if (await this.shouldRun()) {
      this.connection.run();
      await this.watchdog();
      this.background(this.connection.connect());
    }
  }

  async health() {
    const [stopped, fatal] = await Promise.all([this.stopped(), this.ctx.storage.get<Fatal>("gatewayFatal")]);
    return {
      state: stopped ? "stopped" : fatal ? "fatal" : "running",
      fatal: fatal ? { at: new Date(fatal.at).toISOString(), reason: fatal.reason } : null,
      ...this.connection.status(),
    };
  }

  /** Operator start: clears a stop or fatal error and retries now, skipping any backoff. */
  async start() {
    await this.ctx.storage.delete(["gatewayStopped", "gatewayFatal"]);
    // Discord's IDENTIFY budget is still checked.
    this.connection.resetBackoff();
    await this.tick(true);
    return { ok: true };
  }

  // An operator stop survives eviction, deploys and cron; the next start sends a fresh IDENTIFY.
  async stop() {
    await this.ctx.storage.put("gatewayStopped", true);
    this.connection.halt();
    await this.ctx.storage.deleteAlarm();
    return { ok: true };
  }

  /** A cheap nudge from interactions; a no-op when connected or a reconnect is pending. */
  async ensureConnected() {
    await this.tick();
  }

  /** The every-minute cron: sweep even while stopped, retry an old fatal error, and connect. */
  async cron() {
    this.sweep();
    const fatal = await this.ctx.storage.get<Fatal>("gatewayFatal");
    if (fatal && Date.now() - fatal.at >= FATAL_RETRY_MS) await this.ctx.storage.delete("gatewayFatal");
    await this.tick();
  }

  async alarm() {
    try {
      this.sweep();
      await this.tick();
    } catch {
      console.error("gateway_alarm_failed");
      // The runtime drops an alarm after repeated failures; keep the watchdog alive while running.
      if (await this.shouldRun()) await this.watchdog();
    }
  }

  /**
   * Relay a deferred slash command. The interaction request's waitUntil ends 30 s after its
   * response, but a call this object keeps pending lasts until the command finishes.
   */
  async runCommand(interaction: Parameters<Handlers["command"]>[0]) {
    this.relay("command", (handlers) => handlers.command(interaction));
  }

  private async stopped() {
    return (await this.ctx.storage.get("gatewayStopped")) === true;
  }

  private async shouldRun() {
    return !(await this.stopped()) && (await this.ctx.storage.get("gatewayFatal")) === undefined;
  }

  /**
   * Connect if the gateway should run and is not connected. Shared by the alarm, cron and
   * interaction nudges, which never bypass a pending reconnect; only an operator start (`force`) does.
   */
  private async tick(force = false) {
    if (!(await this.shouldRun())) return;
    this.connection.run();
    await this.watchdog();
    if (force || !this.connection.reconnectPending) await this.connection.connect();
  }

  private watchdog() {
    return this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
  }

  private sweep() {
    const before = Date.now() - MARKER_TTL_MS;
    this.sql.exec("DELETE FROM processed_messages WHERE at < ?", before);
    this.sql.exec("DELETE FROM link_replies WHERE at < ?", before);
  }

  private onMessageCreate(message: GatewayMessageCreateDispatchData) {
    // Most guild messages need nothing, so filter before writing a marker.
    if (message.author.bot || !guildAllowed(this.env, message.guild_id)) return;
    const chat = mayAddress(message);
    const links = wantsUnfurl(message);
    if (!chat && !links) return;
    // At most once: the marker is written before relaying, so a replay after a resume or a
    // duplicate delivery is dropped, and a failed relay loses that reply rather than sending
    // it twice. SQL runs synchronously, so concurrent deliveries cannot both claim the message.
    const claimed = this.sql
      .exec("INSERT INTO processed_messages (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING RETURNING id", message.id, Date.now())
      .toArray().length;
    if (!claimed) return;
    if (chat) this.relay("chat", (handlers) => handlers.chat(message, this.connection.botUserId));
    // Link replies are remembered for a day so an edit or delete of the source can remove them.
    if (links) {
      this.relay("unfurl", (handlers) => handlers.unfurl(message), (replyId) => {
        if (!replyId) return;
        this.sql.exec(
          "INSERT OR REPLACE INTO link_replies (message_id, channel_id, reply_id, at) VALUES (?, ?, ?, ?)",
          message.id,
          message.channel_id,
          replyId,
          Date.now(),
        );
      });
    }
  }

  // Editing every fixable link out of a message removes its link reply.
  private onMessageUpdate(message: GatewayMessageUpdateDispatchData) {
    if (typeof message.content !== "string" || fixLinks(message.content).length) return;
    this.dropLinkReply(message.id);
  }

  private dropLinkReply(messageId: string) {
    const [reply] = this.sql
      .exec<{ channel_id: string; reply_id: string }>(
        "DELETE FROM link_replies WHERE message_id = ? RETURNING channel_id, reply_id",
        messageId,
      )
      .toArray();
    if (reply) this.relay("drop_link_reply", (handlers) => handlers.dropLinkReply(reply.channel_id, reply.reply_id));
  }

  /**
   * Call the Worker's `Handlers` entrypoint over loopback RPC, a separate invocation with its own
   * CPU limit, in the background, so the socket, heartbeats and other events never wait on a
   * handler. The pending call keeps that invocation alive, however long it runs. Handlers log
   * their own errors, so a failure here means the call itself failed (an exceeded limit, a
   * reset). It is never retried: the handler may already have posted.
   */
  private relay<T>(event: string, call: (handlers: Service<Handlers>) => Promise<T>, then?: (result: T) => void) {
    const run = async () => {
      let result: T;
      try {
        result = await call((this.ctx.exports as unknown as { Handlers: Service<Handlers> }).Handlers);
      } catch (caught) {
        console.error(`gateway_relay_failed event=${event} error_type=${errorType(caught)}`);
        return;
      }
      then?.(result);
    };
    this.background(run());
  }

  private background(task: Promise<unknown>) {
    task.catch(() => console.error("gateway_background_failed"));
  }
}
