# Working in this repo

Read [README.md](README.md) first. The bot is two TypeScript Cloudflare Workers from one
codebase and one `cloudflare.config.ts`: `ragbot-worker` (interactions, the `DiscordGateway`
Durable Object that holds the gateway socket, and the `ragbot-jobs` queue consumer) and
`ragbot-handlers` (`--mode handlers`: chat answers and link replies). The gateway object calls
`ragbot-handlers` over a service binding for latency-sensitive work and enqueues the rest; slow
commands are enqueued by the interaction handler. `pnpm run deploy` deploys both with the `cf`
CLI, handlers first.

## Ground rules

- Keep it simple. There are no tests or CI; do not add them, or new abstraction layers, unless
  asked. Delete code that nothing uses instead of keeping it for compatibility.
- `cf` bundles the TypeScript directly (through Wrangler, which is why `wrangler` stays a dev
  dependency). `pnpm run typecheck` must pass: it generates `Env` and runtime types from
  `cloudflare.config.ts` (`cf workers types`, into `.cloudflare/types/`) and runs `tsc` with
  unused-code checks. Do not hand-write `Env`.
- Discord payload types come from `discord-api-types`, a type-only dev dependency: import it
  with `import type` only. Values sent at runtime (flags, opcodes, option types) are local
  constants checked with `satisfies`. Prefer inferred types; payloads are trusted after
  authentication, so read fields directly instead of adding shape checks.
- Verify changes by running them: `pnpm run typecheck`, `op run --env-file=.env -- pnpm run dev`,
  and `pnpm run deploy --dry-run` for packaging or binding changes. Deploy with
  `pnpm run deploy` only when asked; it keeps the Workers' secrets. `pnpm run secrets:sync`
  (deploy plus secret upload, under `op run`) is only for new or rotated secrets. Running dev with real
  secrets wakes the gateway object, which connects with the production bot token.
- Node 22.18+ and pnpm 10. Run commands from the repository root through the package scripts
  (`pnpm run d1 <command>` for `cf d1` against the `DB` database; `cf` for anything else, which
  takes resource IDs, not names). Pass script arguments directly after the script name; keep the
  `--` that `op run` needs. Development works natively on Windows; scripts never go through a shell.
- Secrets come from 1Password through `op run`. Never log or commit them, or resolve them into
  files. `cf` signs in with `cf auth login`; it also reads `.env` itself, so never put
  `CLOUDFLARE_API_TOKEN` there (an unresolved `op://` reference overrides the login).

## Layout

- `src/index.ts`: the default export (`fetch`, `scheduled`), interaction signature
  verification and the gateway control bearer check.
- `src/gateway.ts`: the `DiscordGateway` Durable Object (lifecycle, the cheap event filters,
  link reply memory) and the `gateway(env)` stub.
- `src/handlers.ts`: the `ragbot-handlers` Worker's `WorkerEntrypoint` (`chat`, `unfurl`).
- `src/jobs.ts`: the `ragbot-jobs` queue: the `Job` types, `enqueue`, and the consumer that
  claims and runs each job (link reply deletes, slow commands).
- `src/commands.ts`: the `commands` registry, used for both dispatch and registration.
- `src/chat.ts`: mentions and replies. `src/ai.ts`: model calls.
- `src/unfurl.ts`: link fixing (proxy `replacements`, tracking cleanup, link replies), ported
  from unfurlbot. The gateway object stores reply IDs in its `link_replies` SQLite table.
- `src/settings.ts`: the typed AI settings document, its D1 read and `parseSettings`, which
  `scripts/d1.mjs` also uses.
- `src/discord.ts`: Ragbot's Discord calls and replies.
- `src/lib/`: plumbing with no Ragbot logic; nothing in it imports Ragbot code. In `discord/`,
  `gateway.ts` is the gateway protocol (`GatewayConnection`; the Durable Object owns storage and
  dispatch), `rest.ts` the rate-limited fetch, `messages.ts` message bodies, interaction
  webhooks and mentions, `interactions.ts` the signature check. `ai.ts` holds model request
  and response shapes, `media.ts` capped media reads.

To add a command, add an entry to `commands` in `src/commands.ts`. Register commands with
`op run --env-file=.env -- pnpm run register:commands` only when asked.
`scripts/register-commands.mjs` imports `src/commands.ts` with Node's type stripping, so that
module graph must stay free of `cloudflare:workers` imports and non-erasable TypeScript
(enums, namespaces, parameter properties).

## Invariants

- Verify the Discord Ed25519 signature (timestamp plus exact raw body, five-minute window)
  before parsing or dispatching `POST /interactions`.
- `/gateway/start`, `/gateway/stop` and `/gateway/health` require the bearer token and fail
  closed; denials have empty bodies.
- Logs never contain request bodies, headers, tokens or secrets. Log error types, not
  third-party error messages.
- Send credentials only to the fixed Discord, AI and Cloudflare API hosts. Interaction webhook
  URLs contain tokens and are redacted in dev captures.
- D1 `ragbot` is durable data. Change the schema only by adding a migration; keep existing
  resource IDs and migration history.
- AI settings come from a fresh D1 read per AI request; `config/ai/` only seeds new databases
  and is never bundled. There is no AI budget, rate limit or moderation-ban check.
- `/undorag`, `/raghammer` and `/unfurl` require the Mods role `457695154892177418`; `/ragunban` keeps its
  administrator allowlist. `/rag` bans and writes fail closed on D1 errors.
- Respect Discord retry delays and route/global limits; never retry an ambiguous POST.
- Stream media with the 25 MiB cap and never send Discord credentials to media hosts.
- Keep AI reply text and formatting; disable pings with `allowed_mentions`, suppress link
  previews with message flags, and keep the length limit and empty-reply fallback.
- Keep the class name `DiscordGateway` (SQLite storage, declared in `exports` in
  `cloudflare.config.ts`, with the `DiscordGatewayDO` deleted tombstone), the singleton
  `discord-gateway-v2`, the storage keys `gatewaySession`, `gatewayStopped` and `gatewayFatal`,
  and the SQLite tables `processed_messages` and `link_replies`. Renaming or removing the class
  needs a tombstone in `exports`. Never store credentials in Durable Object storage.
- The gateway runs unless stopped or fatal; empty storage means run, and nothing must be needed
  after a deploy. An operator stop persists until `/gateway/start`. Fatal (close codes 4004 and
  4010–4014, refused handshakes other than 408, 429 and 5xx, 401/403 from `GET /gateway/bot`)
  stops retries until `/gateway/start` or the cron's 15-minute retry. Check the session start
  limit (`GET /gateway/bot`) before every IDENTIFY. Cron, the watchdog and interaction nudges
  never bypass a pending reconnect; the watchdog is armed only while the gateway should run.
  Clear `gatewaySession` when Discord invalidates the session or on stop.
- Message handling is at most once. The gateway object claims a `processed_messages` row before
  calling `ragbot-handlers`, and only for messages that may need Ragbot, so ordinary guild
  traffic writes nothing. The queue consumer acks each message before its job runs and claims
  the job's key in D1 `job_claims` before acting; a taken key or a failed claim drops the job.
  Never retry a failed handler call, a failed `send`, or a job that may have posted.
- The gateway object runs no Ragbot logic beyond cheap synchronous filters, the early typing
  indicator and its own storage, and never waits on a handler or job: call and enqueue in the
  background. Latency-sensitive gateway work goes to `ragbot-handlers`, whose methods finish
  their work before returning (no `waitUntil`; the object's pending call keeps them alive) and
  return what the object must store. Work that must outlive its sender (slow commands) or is not
  latency-sensitive goes to the queue, one job per invocation.
- `ragbot-handlers` gets only the bindings its code reads (bot token, D1, AI, application ID).
  `Env` is generated from the gateway branch of the config, so handler code must not read the
  gateway-only bindings.
- Durable Object handler names (`fetch`, `alarm`, `connect`, `webSocket*`) and
  `WorkerEntrypoint` handler names (`fetch`, `scheduled`, `queue`, `tail`, …) are reserved; do
  not reuse them for other methods.
