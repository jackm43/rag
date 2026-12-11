# ragbot

A Discord bot running as two TypeScript **Cloudflare Workers** from one codebase:
`ragbot-worker`, with the `DiscordGateway` Durable Object that holds the Discord gateway
WebSocket, and `ragbot-handlers`, which answers chat and fixes links.
Commands: `/rag`, `/ragboard`, `/raghammer`, `/ragunban`, `/undorag`, `/unfurl`, `/bicture`, `/coinflip`.
Mentions of the bot and replies to it get an AI answer; when someone asks for a picture, the chat
model calls its `create_picture` tool and the reply carries an image made like `/bicture`'s.
Twitter/X and Instagram links get a reply with the link rewritten
to an embed-fixing proxy (from unfurlbot).

`/undorag`, `/raghammer` and `/unfurl` require the Mods role (`457695154892177418`). `/ragunban` is limited
to the administrator user IDs in `src/commands.ts`. `/coinflip` uses a fresh cryptographically
secure random bit for every flip.

## Layout

```text
src/index.ts      Worker entrypoint: Env, fetch (interactions + gateway controls), scheduled
src/gateway.ts    DiscordGateway Durable Object: lifecycle, event filters, link reply memory
src/handlers.ts   ragbot-handlers: chat answers and link replies, called over a service binding
src/jobs.ts       the jobs queue: link reply deletes and slow commands, at-most-once claims
src/commands.ts   slash command definitions and dispatch
src/chat.ts       mentions and replies: reply-chain context, AI answer, analytics
src/unfurl.ts     link fixing: proxy table, tracking cleanup, link replies
src/settings.ts   the typed AI settings document: D1 read and validation
src/ai.ts         Ragbot's model calls: chat with the picture tool, /bicture images
src/discord.ts    Ragbot's Discord calls: lookups, pingless replies, interaction responses
src/lib/          plumbing with no Ragbot logic:
  discord/        gateway protocol, REST rate limits and retries, message bodies and
                  interaction webhooks, interaction signature checks
  ai.ts           Chat Completions, Responses and Workers AI request and response shapes
  media.ts        capped media reads and credential-free downloads
scripts/          command registration and `cf d1` wrapper (migrations, AI settings init)
config/ai/        operator inputs for initializing AI settings in D1
migrations/       D1 schema
```

The entrypoint is a plain module Worker that re-exports its Durable Object and consumes its
own queue:

```ts
export { DiscordGateway };

export default {
  async fetch(request, env, ctx) {
    // POST /interactions, plus the bearer-protected /gateway/{start,stop,health}
  },
  queue: consume, // the ragbot-jobs queue: link reply deletes and slow commands
  async scheduled(controller, env) {
    await gateway(env).cron(); // every minute
  },
} satisfies ExportedHandler<Env, Job>;
```

`gateway(env)` returns the singleton stub (`env.DISCORD_GATEWAY.getByName("discord-gateway-v2")`);
its public methods `start()`, `stop()`, `health()`, `ensureConnected()` and `cron()` are called
over RPC.

### Where work runs

The gateway object only holds the socket, the `processed_messages` claims and the `link_replies`
memory. It filters each event with cheap synchronous checks, claims the ones that may need
Ragbot, and hands them on; it runs no Ragbot logic itself.

| Work | Runs in | Reached by | Why |
| --- | --- | --- | --- |
| chat answers | `ragbot-handlers`, `chat()` | service binding `env.HANDLERS` from the gateway object | latency: milliseconds, where the queue took 2–5 s |
| link replies | `ragbot-handlers`, `unfurl()`, which returns the reply ID for the object to store | same | same |
| link reply deletes | the `ragbot-jobs` queue consumer (`drop_link_reply`) | `env.JOBS.send` from the gateway object | not latency-sensitive |
| slow commands (`/bicture`) | the queue consumer (`command`) | `env.JOBS.send` from the interaction request, after deferring | outlives the request's 30 s `waitUntil` |

**ragbot-handlers** is a second Worker (`src/handlers.ts`, the `handlers` mode of
`cloudflare.config.ts`) with only the bot token, D1, AI and the application ID; it has no routes.
It runs in its own isolate with its own limits, so a crashing, slow or memory-hungry handler
cannot take the socket down. The gateway object calls it in the background, so dispatch and
heartbeats never wait, and keeps the call pending until the handler finishes. The object
claims each message in its SQLite `processed_messages` table before calling, so a replay after
a resume is dropped. Handlers log their own errors; a failed call (an exceeded limit, a reset)
is logged as `handler_call_failed kind=… error_type=…` and never retried, because the handler
may already have posted. A call is cancelled when its caller's context ends, so a deploy that
resets the gateway object loses a reply that is mid-generation.

**The jobs queue** (`src/jobs.ts`) is consumed by `ragbot-worker` itself, one job per
invocation (batch size 1, no batch wait), with up to 15 minutes of wall time; deploys and
gateway resets do not cancel jobs. Failure policy, which keeps handling at most once:

- A failed `send` is logged (`job_enqueue_failed kind=… error_type=…`) and never retried: it
  may still have been delivered. A slow command whose send fails edits its deferred reply to
  say so.
- The consumer acks each message before its job runs. Queues never redelivers an acked message,
  even if the invocation then throws or exceeds a limit, so a job that may have posted is never
  retried. Only a message whose invocation died before the ack, which never started, is
  retried (Queues' default retries).
- Delivery is at least once, so each job first claims a key in the D1 `job_claims` table
  (`drop_link_reply:<reply id>`, `command:<interaction id>`). A taken key drops the job; a
  failed claim drops it too (a slow command then says so). The hourly cron deletes claims
  older than a day.
- A job that throws is logged as `job_failed kind=… error_type=…`.

Discord rate-limit state (`src/lib/discord/rest.ts`) is per isolate, and handlers and consumers
may run in several isolates; every request still waits out any 429 Discord returns.

## Setup

Requires Node 22.18+, pnpm 10, and the 1Password CLI (`op`). `.env` holds `op://`
references, never plaintext secrets; `op run` resolves them for commands that need them.

```sh
pnpm install
pnpm run d1:migrate:local
pnpm run settings:init --local
op run --env-file=.env -- pnpm run dev
```

The Worker is configured in `cloudflare.config.ts` and built and deployed with the `cf` CLI,
which bundles through Wrangler; there is no build, test or CI step. `pnpm run typecheck`
generates `Env` and the runtime types from `cloudflare.config.ts` into `.cloudflare/types/`
(`cf workers types`) and runs `tsc`. Discord payload types come from the type-only
`discord-api-types` package; the few enum values sent at runtime are mirrored as constants
checked against it with `satisfies`. The AI binding
always runs against Cloudflare, even in local development, so `cf` needs to be signed in
(`cf auth login`). `cf` reads `.env` on its own, so `.env` must not set `CLOUDFLARE_API_TOKEN`:
an unresolved `op://` reference there overrides the login. Local D1 data lives in `.cloudflare/`.

| Command | Purpose |
| --- | --- |
| `op run --env-file=.env -- pnpm run dev` | Run the bot locally |
| `pnpm run typecheck` | Generate binding types and type-check |
| `pnpm run deploy` | Deploy the bot's code; the Workers keep their secrets (`--dry-run` validates packaging) |
| `pnpm run secrets:sync` | Deploy and upload the secrets from 1Password (runs `op run` itself) |
| `pnpm run d1:migrate:remote` | Apply D1 migrations to production |
| `pnpm run settings:init --local` | Create the local AI settings row if none exists |
| `pnpm run settings:init` | Same, for a new production database |
| `pnpm run d1 query --sql "..."` | Any `cf d1` command against the `DB` database (`raw` also takes `--local`) |
| `op run --env-file=.env -- pnpm run register:commands` | Register slash commands in the guild |

`scripts/d1.mjs` reads the D1 ID from `cloudflare.config.ts` (`cf d1` accepts only IDs) and starts
`cf` without a shell, so the scripts work the same on Windows.

Pass script arguments directly after the script name (`pnpm run deploy --dry-run`); the `--` in
`op run --env-file=.env --` belongs to 1Password.

`ragbot-worker` needs the secrets `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` and
`GATEWAY_CONTROL_TOKEN`, and `ragbot-handlers` needs `DISCORD_BOT_TOKEN` (declared in `cloudflare.config.ts`, so a deploy fails if one is missing).
Deployed Workers keep their secrets, so only `pnpm run secrets:sync` needs 1Password: it runs
the deploy under `op run` with `config/handlers.secrets.env` and `config/worker.secrets.env`,
which name each Worker's secrets with empty values that the resolved environment overrides.
Run it for a new Worker or after rotating a secret. Locally, `cf dev` reads them from the `op run` environment.

## Deploying

```sh
pnpm run d1:migrate:remote
pnpm run deploy
```

`pnpm run deploy` (`scripts/deploy.mjs`) deploys `ragbot-handlers` (`cf deploy --mode handlers`)
and then `ragbot-worker`, which binds to it; arguments such as `--dry-run` go to both. To
deploy only the handler Worker, run `pnpm exec cf deploy --mode handlers`. Locally, `pnpm exec cf dev --mode handlers -- --port 8798` runs the handler Worker,
and `pnpm run dev` in another terminal connects to it.

The `ragbot-jobs` queue must exist before the first deploy that uses it; create it once with
`pnpm exec cf queues create --queue-name ragbot-jobs`.

Deployments keep the Worker name, domain, D1 database, Durable Object class, singleton name,
storage keys and Durable Object `exports` (SQLite `DiscordGateway`; `DiscordGatewayDO` is the
deleted tombstone of the old legacy-KV class). There is no post-deploy start step: the `deploy`
script passes `--durable-objects-code-update-mode immediate`, so a deploy resets the gateway
object at once (by default Cloudflare lets an active object keep its old code for up to five
minutes, and the open gateway socket keeps it active), and the next wake (the every-minute cron, its watchdog alarm, or any
interaction) resumes the stored session or identifies afresh; Discord replays missed events.
A gateway an operator stopped stays stopped across deploys. After deploying, check
`/gateway/health` and smoke-test `/rag`, `/ragboard`, a mention and `/bicture`.

## AI settings

Models, prompts and generation settings live in one revisioned D1 row, `ai_runtime_settings`,
as one JSON document with a `chat` object (model, prompt, temperature, history limit, gateway)
and an `image` object (the active profile and each profile's model, gateway and parameters).
`parseSettings` in `src/settings.ts` checks every field.
Every AI request reads the row from the D1 primary, so a saved change applies to the next
request without a redeploy. A failed read stops the request instead of using stale settings.

`config/ai/` only seeds a new database: `pnpm run settings:init` (remote, or `--local`) writes
the row from `settings.json` and `chat-system-prompt.md` and never overwrites an existing one. To check the live row:

```sh
pnpm run d1 query --sql "SELECT revision FROM ai_runtime_settings"
```

Change settings by updating the row's `document` (and `revision`) in D1. Chat requests use the provider's default output length.
`reasoningEffort` is sent when set in the chat settings; choosing another model clears it.
AI Gateway logs carry five metadata entries: request kind, Discord user, channel and message
IDs, and the settings revision.

Every chat reply and picture is recorded in `rag_ai_interactions` (prompt, reply, model, settings
revision, durations, and prompt, completion, reasoning and cached token counts) and logged as one
`ai_interaction` JSON line in Workers Logs with the same numbers but no message text. The chat
system prompt gets today's UTC date appended.

## Discord behavior

- Interaction requests are verified (Ed25519 over timestamp plus raw body, five-minute window)
  before parsing; bodies over 1 MiB are refused with 413 while streaming, before they are
  buffered or hashed. Commands run inside the interaction request and answer in its response; one
  still running after 2 seconds defers and edits the deferred reply instead. Edits of the response
  (a later reply, or one with files) wait until a second after it, so Discord has it first. `/bicture` always
  defers and runs as a queue job, so it can outlive the request's 30-second `waitUntil` window.
  `/rag` bans and writes fail closed on D1 errors.
- Operator routes require `Authorization: Bearer $GATEWAY_CONTROL_TOKEN`:
  `POST /gateway/start`, `POST /gateway/stop`, `GET /gateway/health`. Denials have empty bodies.
  Health returns `state` (`running`, `stopped` or `fatal`), the fatal `reason` and time,
  `connected`, `resumable`, `reconnectPending`, `attempts`, `lastDispatchAt` and
  `lastHeartbeatAckAt`; never tokens or session IDs.
- `/undorag`, `/raghammer`, `/ragunban` and `/unfurl` register with `default_member_permissions` set to
  Moderate Members, which only hides them in Discord; the role and allowlist checks still decide.
  Cloudflare Access also guards `/gateway/*` on `ragbot.jsmunro.me`; call them through
  `cloudflared access login https://ragbot.jsmunro.me` and `cloudflared access curl`.
- AI replies keep the model's text and formatting, are capped at 1,900 characters, fall back to
  a fixed message when empty, never ping anyone, and suppress link previews. When the answer
  fails before the reply is posted, a short failure message is posted instead.
- The gateway object shows "Ragbot is typing…" as soon as a message certainly addresses the bot
  (a mention of its user or application, or a reply to one of its messages); the chat handler
  keeps the indicator up until it replies.
- Mentions of the bot, its application or one of its roles are stripped from the prompt.
- Context follows the explicit reply chain in the same channel, up to `historyLimit` messages
  (at most 12); unrelated channel messages are never fetched. Pingless replies to the bot count.
- REST calls respect Discord's route and global rate limits, retry 429s after Discord's delay,
  and retry network errors and 5xx only for idempotent methods: a POST is never replayed.
  Each call gets at most four attempts within 25 seconds.
- Generated media is downloaded without credentials and capped at 25 MiB while streaming.
- Only guilds in `ALLOWED_GUILD_IDS` are served.

## Link fixing

Messages with links to a host in `replacements` get one reply listing each
link with its hostname swapped to the proxy (`x.com` → `fxtwitter.com`, `instagram.com` →
`oginstagram.com`) and common
tracking parameters (`utm_*`, `fbclid`, `igshid`, `si`, …) removed. A `!` before a link
(`!https://…` or `! https://…`), wrapping it in `<…>`, or putting it inside a `||spoiler||` skips
it. To add a platform, add a row to `replacements`; any proxy that mirrors the original path works.
`/unfurl platform:<x|instagram|all> state:<enable|disable>` turns a platform off or back on; the
disabled ones are rows in D1 `unfurl_disabled_platforms`, read by the handler for each message.

- Link replies keep their embeds, ping no one and are sent with `SUPPRESS_NOTIFICATIONS`, which
  is also how Ragbot recognizes them: replying to one does not start an AI answer, and they are
  left out of AI reply-chain context.
- With **Manage Messages**, Ragbot hides the original message's broken embeds; without it both
  previews show. The bot also needs **Embed Links** in the channel.
- Each reply is remembered in the gateway object's `link_replies` SQLite table for a day.
  Deleting the source message, or editing every fixable link out of it, deletes the reply.

## Gateway reliability

- The gateway runs unless an operator stopped it or Discord refused it. Empty storage means
  run. `POST /gateway/stop` stores `gatewayStopped`, which persists across restarts, deploys and
  cron until `POST /gateway/start`. A fatal refusal stores `gatewayFatal` (time and a reason such
  as `close_4004` or `gateway_bot_401`) and stops retries; `/gateway/start` clears it at once and
  the cron clears it once it is 15 minutes old, so a bad setting cannot spend the IDENTIFY budget.
- A cron every minute and a one-minute watchdog alarm (armed only while the gateway should run)
  connect a restarted object; authenticated interactions nudge it too. None of them bypass a
  pending reconnect; only `/gateway/start` does.
- The session (ID, resume URL, sequence, bot user ID) is stored under `gatewaySession`. After a
  restart the object resumes it. The sequence is saved on heartbeat ACKs rather than on every
  event, so replays are expected: a `processed_messages` SQLite row, written before a message is
  handed on, makes handling at most once. Only messages that may need Ragbot (a mention, a reply,
  or a fixable link, from a non-bot in an allowed guild) get a row, so ordinary guild traffic
  writes nothing. The alarm and the cron delete rows and link replies older than a day.
- Reconnects back off exponentially from 1 second to 5 minutes with jitter, resetting after
  READY or RESUMED. Invalid sessions wait 1–5 seconds; close codes 4003, 4007 and 4009 start a
  new session.
- Every IDENTIFY first checks Discord's session start limit (`GET /gateway/bot`) and waits for
  the reset when it is spent, because exceeding it resets the bot token.
- The socket opens with a `fetch()` upgrade, so refused handshakes report their status: 408,
  429 and 5xx back off (respecting `Retry-After`), a refused resume host starts a new session,
  and anything else is fatal.
- Close codes 4004 and 4010–4014, and 401 or 403 from `GET /gateway/bot`, are fatal.
- Expired `/rag` bans are deleted hourly by the cron.
- Only `wss://` hosts under `discord.gg` are accepted, because IDENTIFY carries the bot token.
  Credentials are never stored in Durable Object storage.
