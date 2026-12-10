import { bindings, defineConfig, exports, triggers } from "cf/config";

// Two Workers from one config. The default is ragbot-worker (interactions, the gateway object,
// the jobs queue). `--mode handlers` selects ragbot-handlers, which the gateway object calls over
// a service binding for chat and link replies. `pnpm run deploy` deploys handlers first.

// D1 migrations live in migrations/; apply them with the d1:migrate scripts.
export const database = bindings.d1({
	name: "ragbot",
	id: "5833b0bb-7806-483e-9015-32e209ce2fb0",
});

const shared = {
	compatibilityDate: "2026-09-26",
	workersDev: false,
	observability: {
		logs: {
			enabled: true,
			invocationLogs: true,
		},
		traces: {
			enabled: true,
		},
	},
};

const discord = {
	DISCORD_APPLICATION_ID: bindings.text("1496842508251172895"),
	DISCORD_BOT_TOKEN: bindings.secret(),
	DB: database,
	AI: bindings.ai({}),
};

const gateway = {
	...shared,
	name: "ragbot-worker",
	compatibilityFlags: [
		"durable_object_io_tasks_prevent_eviction",
	],
	entrypoint: "src/index.ts",
	domains: [
		"ragbot.jsmunro.me",
	],
	triggers: [
		// Link reply deletes and slow commands. One job per invocation, delivered as soon as it
		// is sent; jobs are acked before they run, so a retry only replays one that never started.
		triggers.queue({
			name: "ragbot-jobs",
			maxBatchSize: 1,
			maxBatchTimeout: 0,
		}),
		// Every minute, so the gateway starts by itself within a minute of a deploy.
		triggers.scheduled({
			schedule: "* * * * *",
		}),
	],
	env: {
		...discord,
		ALLOWED_GUILD_IDS: bindings.text("457689460096630794"),
		DISCORD_PUBLIC_KEY: bindings.secret(),
		GATEWAY_CONTROL_TOKEN: bindings.secret(),
		DISCORD_GATEWAY: bindings.durableObject({
			worker: "ragbot-worker",
			exportName: "DiscordGateway",
		}),
		HANDLERS: bindings.worker({ worker: "ragbot-handlers" }),
		JOBS: bindings.queue<import("./src/jobs.ts").Job>({ name: "ragbot-jobs" }),
	},
	exports: {
		DiscordGateway: exports.durableObject({ storage: "sqlite" }),
		// The legacy-KV namespace of the previous class; it held only gateway state.
		DiscordGatewayDO: exports.durableObject({ state: "deleted" }),
	},
};

// Chat answers and link replies, in their own isolate; no routes, only the service binding.
const handlers = {
	...shared,
	name: "ragbot-handlers",
	entrypoint: "src/handlers.ts",
	env: discord,
};

export default defineConfig(({ mode }) => ({
	accountId: "314e7e015b5f4429c4e2da1e6ec93271",
	// Typed as the gateway so the generated `Env` has every binding (the branches' intersection
	// would drop most of them); ragbot-handlers code only reads the `discord` bindings.
	worker: (mode === "handlers" ? handlers : gateway) as typeof gateway,
}));
