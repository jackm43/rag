// Slash commands: `definitions` is what Discord registers and `dispatch` runs them.
import type {
  APIApplicationCommandBasicOption,
  APIApplicationCommandInteractionDataBasicOption,
  APIChatInputApplicationCommandInteraction,
  ApplicationCommandOptionType,
  RESTPutAPIApplicationGuildCommandsJSONBody,
} from "discord-api-types/v10";
import { errorType, generateImage, pictureCaption, recordInteraction, type Attribution, type AiRecord } from "./ai.ts";
import { guildAllowed, reply, username } from "./discord.ts";
import { displayName, type Attachment } from "./lib/discord/messages.ts";
import { loadSettings } from "./settings.ts";
import { replacements } from "./unfurl.ts";

const MODS_ROLE_ID = "457695154892177418";
const ADMIN_IDS = new Set(["107426926909517824", "116163000339136518", "102637456385392640", "114128631474683907"]);
// Discord hides these commands from members without Moderate Members. It only hides them: the
// role and allowlist checks below still decide. Server admins can change this per command under
// Server Settings > Integrations.
const MODERATOR_PERMISSIONS = String(1n << 40n);

// discord-api-types is type-only here, so the option types Ragbot uses are mirrored and checked against it.
const OptionType = { STRING: 3, USER: 6 } as const satisfies Record<string, ApplicationCommandOptionType>;

type Interaction = APIChatInputApplicationCommandInteraction;
type Context = ReturnType<typeof context>;
type Command = {
  description: string;
  options?: APIApplicationCommandBasicOption[];
  admin?: boolean; // limited to ADMIN_IDS
  role?: string; // guild role required to run it
  permissions?: string; // default_member_permissions: who sees the command in Discord
  slow?: boolean; // always defers and runs from the jobs queue, outliving the interaction request
  run(ctx: Context): Promise<unknown>;
};

const user = (description: string): APIApplicationCommandBasicOption => ({
  type: OptionType.USER,
  name: "user",
  description,
  required: true,
});
const text = (name: string, description: string, max_length: number, min_length = 1): APIApplicationCommandBasicOption => ({
  type: OptionType.STRING,
  name,
  description,
  required: true,
  min_length,
  max_length,
});

const choice = (name: string, description: string, choices: { name: string; value: string }[]): APIApplicationCommandBasicOption => ({
  type: OptionType.STRING,
  name,
  description,
  required: true,
  choices,
});

const relativeTime = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `<t:${Math.floor(ms / 1000)}:R>`;
};

export const commands: Record<string, Command> = {
  rag: {
    description: "Record a rag against a user",
    options: [user("User to mark as ragging")],
    async run({ env, invoker, option, reply, targetName }) {
      const target = option("user");
      const name = await targetName(target);
      const now = new Date().toISOString();
      // One transaction: the writes only apply when the invoker has no active ban.
      const unbanned = "NOT EXISTS (SELECT 1 FROM rag_command_bans WHERE banned_user_id = ? AND expires_at > ?)";
      const [ban, , totals] = await env.DB.batch<any>([
        env.DB.prepare(
          "SELECT expires_at FROM rag_command_bans WHERE banned_user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
        ).bind(invoker.id, now),
        env.DB.prepare(
          `INSERT INTO rag_events (ragged_user_id, ragged_username, reported_by_user_id, reported_by_username) SELECT ?, ?, ?, ? WHERE ${unbanned}`,
        ).bind(target, name, invoker.id, invoker.username, invoker.id, now),
        env.DB.prepare(
          `INSERT INTO rag_totals (ragged_user_id, ragged_username, rag_count, updated_at) SELECT ?, ?, 1, CURRENT_TIMESTAMP WHERE ${unbanned} ON CONFLICT(ragged_user_id) DO UPDATE SET rag_count = rag_count + 1, ragged_username = excluded.ragged_username, updated_at = CURRENT_TIMESTAMP RETURNING rag_count`,
        ).bind(target, name, invoker.id, now),
      ]);
      if (ban.results.length) return reply(`You cannot use /rag until ${relativeTime(ban.results[0].expires_at)}.`);
      return reply(`<@${target}> just ragged. Total: ${totals.results[0].rag_count}`, { users: [target] });
    },
  },

  ragboard: {
    description: "Show the rag leaderboard",
    async run({ env, reply }) {
      const { results } = await env.DB.prepare(
        "SELECT ragged_user_id, ragged_username, rag_count FROM rag_totals ORDER BY rag_count DESC, ragged_user_id ASC LIMIT 10",
      ).all<{ ragged_user_id: string; ragged_username: string | null; rag_count: number }>();
      if (!results.length) return reply("No rags have been recorded yet.");
      const lines = results.map((row, i) => {
        const mention = `<@${row.ragged_user_id}>`;
        return `${i + 1}. ${row.ragged_username ? `${row.ragged_username} (${mention})` : mention} - ${row.rag_count}`;
      });
      return reply(`Ragboard\n${lines.join("\n")}`);
    },
  },

  undorag: {
    description: "Undo the last rag recorded against a user",
    options: [user("User whose last rag should be undone")],
    role: MODS_ROLE_ID,
    permissions: MODERATOR_PERMISSIONS,
    async run({ env, option, reply }) {
      const target = option("user");
      const latest = await env.DB.prepare("SELECT id FROM rag_events WHERE ragged_user_id = ? ORDER BY id DESC LIMIT 1")
        .bind(target)
        .first<{ id: number }>();
      if (!latest) return reply(`<@${target}> has no rags to undo.`, { users: [target] });
      const [, totals] = await env.DB.batch<{ rag_count: number }>([
        env.DB.prepare("DELETE FROM rag_events WHERE id = ?").bind(latest.id),
        env.DB.prepare(
          "UPDATE rag_totals SET rag_count = max(rag_count - 1, 0), updated_at = CURRENT_TIMESTAMP WHERE ragged_user_id = ? RETURNING rag_count",
        ).bind(target),
      ]);
      const count = totals.results[0]?.rag_count ?? 0;
      return reply(`Undid the last rag for <@${target}>. Total: ${count}`, { users: [target] });
    },
  },

  raghammer: {
    description: "Temporarily block a user from using /rag",
    options: [user("User to block from /rag"), text("timeframe", "Examples: 5m, 1h, 1d. Use only m, h, or d.", 12, 2)],
    role: MODS_ROLE_ID,
    permissions: MODERATOR_PERMISSIONS,
    async run({ env, invoker, option, reply, targetName }) {
      const target = option("user");
      // max_length 12 keeps the number exact; the 365d cap below bounds the rest.
      const match = /^([1-9][0-9]*)([mhd])$/.exec(option("timeframe").toLowerCase());
      if (!match) return reply("Timeframe must use minutes, hours, or days, like 5m, 1h, or 1d.");
      const seconds = Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2] as "m" | "h" | "d"];
      if (seconds > 365 * 86400) return reply("Timeframe must be 365d or less.");
      await env.DB.prepare(
        "INSERT INTO rag_command_bans (banned_user_id, banned_username, banned_by_user_id, banned_by_username, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(target, await targetName(target), invoker.id, invoker.username, new Date(Date.now() + seconds * 1000).toISOString())
        .run();
      return reply(`<@${target}> cannot use /rag for ${match[1]}${match[2]}.`, { users: [target] });
    },
  },

  ragunban: {
    description: "Remove a user's current /rag ban",
    options: [user("User to allow back onto /rag")],
    admin: true,
    permissions: MODERATOR_PERMISSIONS,
    async run({ env, option, reply }) {
      const target = option("user");
      const { meta } = await env.DB.prepare("DELETE FROM rag_command_bans WHERE banned_user_id = ? AND expires_at > ?")
        .bind(target, new Date().toISOString())
        .run();
      const message = meta.changes ? `<@${target}> can use /rag again.` : `<@${target}> does not have an active /rag ban.`;
      return reply(message, { users: [target] });
    },
  },

  unfurl: {
    description: "Turn link fixing on or off for a platform",
    options: [
      choice("platform", "Platform to change", [
        ...replacements.map(({ name, label }) => ({ name: label, value: name })),
        { name: "All", value: "all" },
      ]),
      choice("state", "Fix this platform's links or not", [
        { name: "enable", value: "enable" },
        { name: "disable", value: "disable" },
      ]),
    ],
    role: MODS_ROLE_ID,
    permissions: MODERATOR_PERMISSIONS,
    async run({ env, invoker, option, reply }) {
      const platform = option("platform");
      const targets = replacements.filter((rule) => platform === "all" || rule.name === platform);
      if (!targets.length) return reply("Unknown platform.");
      const enable = option("state") === "enable";
      const now = new Date().toISOString();
      await env.DB.batch(
        targets.map((rule) =>
          enable
            ? env.DB.prepare("DELETE FROM unfurl_disabled_platforms WHERE platform = ?").bind(rule.name)
            : env.DB.prepare(
                "INSERT INTO unfurl_disabled_platforms (platform, disabled_by_user_id, disabled_at) VALUES (?, ?, ?) ON CONFLICT (platform) DO NOTHING",
              ).bind(rule.name, invoker.id, now),
        ),
      );
      const names = platform === "all" ? "all platforms" : targets[0].label;
      return reply(`Link fixing ${enable ? "enabled" : "disabled"} for ${names}.`);
    },
  },

  bicture: {
    description: "Generate an image with Cloudflare AI",
    options: [text("prompt", "Image prompt", 2000)],
    slow: true,
    async run({ env, option, reply, attribution }) {
      const row: AiRecord = { source: attribution("bicture"), prompt: option("prompt"), model: "unknown", startedAt: Date.now(), error: null };
      try {
        const settings = await loadSettings(env.DB);
        row.revision = settings.revision;
        const image = await generateImage(env, settings, row.prompt, row.source);
        row.model = image.model;
        row.aiMs = image.ms;
        if (!(await reply(pictureCaption(row.prompt), { files: [image.file] }))) {
          row.error = "DiscordUploadRejected";
          await reply("The image was generated, but Discord rejected the upload. Please try again.");
        }
      } catch (caught) {
        row.error = errorType(caught);
        console.error(`bicture_command_failed error_type=${row.error}`);
        await reply("Could not generate that image. Try a different prompt.");
      } finally {
        await recordInteraction(env, row);
      }
    },
  },

  coinflip: {
    description: "Flip a fair coin: heads or tails",
    async run({ reply }) {
      // A fresh cryptographically secure bit gives each side exactly the same probability.
      return reply(crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? "tails" : "heads");
    },
  },
};

export const definitions: RESTPutAPIApplicationGuildCommandsJSONBody = Object.entries(commands).map(
  ([name, { description, options, permissions }]) => ({
    name,
    description,
    options,
    ...(permissions && { default_member_permissions: permissions }),
  }),
);

type Send = (content: string, options?: { users?: string[]; files?: Attachment[] }) => Promise<boolean>;

function context(env: Env, interaction: Interaction, send: Send) {
  // Guild interactions carry `member`, DMs `user`; one is always present.
  const invoker = (interaction.member?.user ?? interaction.user)!;
  // Ragbot's commands only have basic options (no subcommands).
  const options = (interaction.data.options ?? []) as APIApplicationCommandInteractionDataBasicOption[];
  return {
    env,
    invoker,
    option: (name: string): string => String(options.find((option) => option.name === name)?.value ?? "").trim(),
    reply: send,
    attribution: (kind: string): Attribution => ({
      kind,
      userId: invoker.id,
      username: displayName(invoker, interaction.member?.nick),
      channelId: interaction.channel_id,
      messageId: interaction.id,
    }),
    // Prefer the user Discord resolved with the interaction; look anyone else up.
    targetName: async (id: string): Promise<string | null> =>
      interaction.data.resolved?.users?.[id]?.username ?? (await username(env, id)),
  };
}

const find = (name: string) => (Object.hasOwn(commands, name) ? commands[name] : undefined);

/** Slow commands run from the jobs queue; the rest run inside the interaction request. */
export const isSlow = (interaction: Interaction) => find(interaction.data.name)?.slow === true;

/**
 * Run a verified command. Replies edit the deferred response unless `send` says otherwise.
 * Never rejects.
 */
export async function dispatch(
  env: Env,
  interaction: Interaction,
  send: Send = (content, options) => reply(interaction, content, options),
) {
  const ctx = context(env, interaction, send);
  const name = interaction.data.name;
  const command = find(name);
  try {
    if (!guildAllowed(env, interaction.guild_id)) await ctx.reply("This bot only works in its home server.");
    else if (!command) await ctx.reply("Unknown command.");
    else if (command.admin && !ADMIN_IDS.has(ctx.invoker.id)) await ctx.reply(`You are not allowed to use /${name}.`);
    else if (command.role && !interaction.member?.roles.includes(command.role)) {
      // A role mention names the role without pinging it (replies allow no role pings).
      await ctx.reply(`You need the <@&${command.role}> role to use /${name}.`);
    } else await command.run(ctx);
  } catch {
    console.error("command_execute_failed");
    await ctx.reply("Command failed. Try again.").catch(() => console.warn("command_failure_notice_failed"));
  }
}
