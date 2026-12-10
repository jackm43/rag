// One Durable Object holds Ragbot's Discord gateway session and answers its messages in-process.
import { DurableObject } from "cloudflare:workers";
import type {
  GatewayMessageCreateDispatchData,
  GatewayMessageDeleteDispatchData,
  GatewayMessageUpdateDispatchData,
} from "discord-api-types/v10";
import { handleMessage, mayAddress } from "./chat.ts";
import { dispatch } from "./commands.ts";
import { guildAllowed } from "./discord.ts";
import { GatewayConnection, Intents, type Session } from "./lib/discord/gateway.ts";
import { dropLinkReply, fixLinks, unfurl, wantsUnfurl } from "./unfurl.ts";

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
        else if (type === "MESSAGE_UPDATE") this.background(this.onMessageUpdate(data));
        else if (type === "MESSAGE_DELETE") this.background(this.onMessageDelete(data));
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
    await this.migrateLegacyKeys();
    const session = await this.ctx.storage.get<Session>("gatewaySession");
    if (session) this.connection.restore(session);
    if (await this.shouldRun()) {
      this.connection.run();
      await this.watchdog();
      this.background(this.connection.connect());
    }
  }

  // Older versions kept an on/off flag and per-message keys in KV storage. Once moved, this
  // finds nothing; delete it after it has run in production.
  private async migrateLegacyKeys() {
    await this.ctx.storage.delete("gatewayEnabled");
    const markers = await this.ctx.storage.list<number>({ prefix: "processed:" });
    const replies = await this.ctx.storage.list<{ channelId: string; replyId: string; at: number }>({ prefix: "linkReply:" });
    for (const [key, at] of markers) {
      this.sql.exec("INSERT OR IGNORE INTO processed_messages (id, at) VALUES (?, ?)", key.slice("processed:".length), at);
    }
    for (const [key, reply] of replies) {
      this.sql.exec(
        "INSERT OR IGNORE INTO link_replies (message_id, channel_id, reply_id, at) VALUES (?, ?, ?, ?)",
        key.slice("linkReply:".length),
        reply.channelId,
        reply.replyId,
        reply.at,
      );
    }
    const keys = [...markers.keys(), ...replies.keys()];
    // storage.delete accepts at most 128 keys per call.
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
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
   * Run a deferred slash command here: pending work keeps a Durable Object alive for up to
   * 15 minutes, while the interaction request's waitUntil ends 30 s after its response.
   */
  async runCommand(interaction: Parameters<typeof dispatch>[1]) {
    this.ctx.waitUntil(dispatch(this.env, interaction));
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
    if (!mayAddress(message) && !wantsUnfurl(message)) return;
    // At most once: the marker is written before handling, so a replay after a resume or a
    // duplicate delivery is dropped, and a crash mid-reply loses that reply rather than sending
    // it twice. SQL runs synchronously, so concurrent deliveries cannot both claim the message.
    const claimed = this.sql
      .exec("INSERT INTO processed_messages (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING RETURNING id", message.id, Date.now())
      .toArray().length;
    if (!claimed) return;
    this.background(Promise.all([handleMessage(this.env, message, this.connection.botUserId), this.unfurl(message)]));
  }

  // Link replies are remembered for a day so an edit or delete of the source can remove them.
  private async unfurl(message: GatewayMessageCreateDispatchData) {
    try {
      const replyId = await unfurl(this.env, message);
      if (replyId) {
        this.sql.exec(
          "INSERT OR REPLACE INTO link_replies (message_id, channel_id, reply_id, at) VALUES (?, ?, ?, ?)",
          message.id,
          message.channel_id,
          replyId,
          Date.now(),
        );
      }
    } catch {
      console.error("unfurl_failed");
    }
  }

  // Editing every fixable link out of a message removes its link reply.
  private async onMessageUpdate(message: GatewayMessageUpdateDispatchData) {
    if (typeof message.content !== "string" || fixLinks(message.content).length) return;
    await this.dropLinkReply(message.id);
  }

  private onMessageDelete(message: GatewayMessageDeleteDispatchData) {
    return this.dropLinkReply(message.id);
  }

  private async dropLinkReply(messageId: string) {
    const [reply] = this.sql
      .exec<{ channel_id: string; reply_id: string }>(
        "DELETE FROM link_replies WHERE message_id = ? RETURNING channel_id, reply_id",
        messageId,
      )
      .toArray();
    if (reply) await dropLinkReply(this.env, reply.channel_id, reply.reply_id);
  }

  private background(task: Promise<unknown>) {
    task.catch(() => console.error("gateway_background_failed"));
  }
}
