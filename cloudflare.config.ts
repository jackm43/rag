import { bindings, defineConfig, exports, triggers } from "cf/config";

// D1 migrations live in migrations/; apply them with the d1:migrate scripts.
export default defineConfig({
	accountId: "314e7e015b5f4429c4e2da1e6ec93271",
	worker: {
		name: "ragbot-worker",
		compatibilityDate: "2026-09-26",
		compatibilityFlags: [
			"durable_object_io_tasks_prevent_eviction",
		],
		entrypoint: "src/index.ts",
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
		domains: [
			"ragbot.jsmunro.me",
		],
		triggers: [
			// Gateway events and slow commands. One job per invocation, delivered as soon as it is
			// sent; jobs are acked before they run, so a retry only replays one that never started.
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
			DISCORD_APPLICATION_ID: bindings.text("1496842508251172895"),
			ALLOWED_GUILD_IDS: bindings.text("457689460096630794"),
			DISCORD_PUBLIC_KEY: bindings.secret(),
			DISCORD_BOT_TOKEN: bindings.secret(),
			GATEWAY_CONTROL_TOKEN: bindings.secret(),
			DB: bindings.d1({
				name: "ragbot",
				id: "5833b0bb-7806-483e-9015-32e209ce2fb0",
			}),
			DISCORD_GATEWAY: bindings.durableObject({
				worker: "ragbot-worker",
				exportName: "DiscordGateway",
			}),
			AI: bindings.ai({}),
			JOBS: bindings.queue<import("./src/jobs.ts").Job>({ name: "ragbot-jobs" }),
		},
		exports: {
			DiscordGateway: exports.durableObject({ storage: "sqlite" }),
			// The legacy-KV namespace of the previous class; it held only gateway state.
			DiscordGatewayDO: exports.durableObject({ state: "deleted" }),
		},
	},
});
