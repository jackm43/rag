// One Durable Object holds Ragbot's Discord gateway session. It filters events cheaply and
// enqueues the ones that may need Ragbot; the jobs queue consumer runs all Ragbot logic.
import { DurableObject } from "cloudflare:workers";
import type { GatewayMessageCreateDispatchData, GatewayMessageUpdateDispatchData } from "discord-api-types/v10";
import { errorType } from "./ai.ts";
import { certainlyAddresses, mayAddress } from "./chat.ts";
import { guildAllowed, sendTyping } from "./discord.ts";
import { enqueue, type Job } from "./jobs.ts";
import { GatewayConnection, Intents, type Session } from "./lib/discord/gateway.ts";
import { fixLinks, wantsUnfurl } from "./unfurl.ts";

const WATCHDOG_MS = 60_000;
const LINK_REPLY_TTL_MS = 86_400_000;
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
    // Dedupe moved to D1 `job_claims`, which the queue consumer checks.
    this.sql.exec(`
      DROP TABLE IF EXISTS processed_messages;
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

  /** Called by the unfurl job: remember a link reply so an edit or delete of the source removes it. */
  async rememberLinkReply(messageId: string, channelId: string, replyId: string) {
    this.sql.exec(
      "INSERT OR REPLACE INTO link_replies (message_id, channel_id, reply_id, at) VALUES (?, ?, ?, ?)",
      messageId,
      channelId,
      replyId,
      Date.now(),
    );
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
    this.sql.exec("DELETE FROM link_replies WHERE at < ?", Date.now() - LINK_REPLY_TTL_MS);
  }

  // Most guild messages need nothing, so filter before enqueueing; the consumer claims each job.
  private onMessageCreate(message: GatewayMessageCreateDispatchData) {
    if (message.author.bot || !guildAllowed(this.env, message.guild_id)) return;
    const botUserId = this.connection.botUserId;
    if (mayAddress(message)) {
      // The queue takes a moment to deliver, so show "Ragbot is typing…" now when the message
      // certainly addresses the bot; the chat job keeps it up and its reply clears it.
      if (certainlyAddresses(message, botUserId, this.env.DISCORD_APPLICATION_ID)) this.typing(message.channel_id);
      this.enqueue({ kind: "chat", message, botUserId });
    }
    if (wantsUnfurl(message)) this.enqueue({ kind: "unfurl", message });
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
    if (reply) this.enqueue({ kind: "drop_link_reply", channelId: reply.channel_id, replyId: reply.reply_id });
  }

  /**
   * Enqueue in the background, so the socket, heartbeats and other events never wait. A failed
   * send is logged and dropped, never retried: it may still have been delivered.
   */
  private enqueue(job: Job) {
    this.background(
      enqueue(this.env, job).catch((caught) => console.error(`job_enqueue_failed kind=${job.kind} error_type=${errorType(caught)}`)),
    );
  }

  private typing(channelId: string) {
    this.background(
      sendTyping(this.env, channelId).then(
        (response) => response.body?.cancel(),
        () => console.warn("typing_indicator_failed"),
      ),
    );
  }

  private background(task: Promise<unknown>) {
    task.catch(() => console.error("gateway_background_failed"));
  }
}
