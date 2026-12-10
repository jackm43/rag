// Deploy ragbot-handlers, then ragbot-worker, which binds to it. Arguments (such as --dry-run)
// go to both. cf starts without a shell, so this works the same on Windows.
//   op run --env-file=.env -- pnpm run deploy [--dry-run]
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const bin = createRequire(import.meta.url).resolve("cf/package.json").replace(/package\.json$/, "bin/cf");
const args = process.argv.slice(2);

function deploy(...flags) {
  const { status } = spawnSync(process.execPath, [bin, "deploy", ...flags, ...args], { stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
}

// ragbot-handlers takes its one secret, the bot token, from the `op run` environment on every
// deploy: config/handlers.secrets.env names it with an empty value, and the process value
// overrides it, so nothing resolved is written anywhere. Refuse to run without it, or an empty
// or unresolved token would be uploaded.
const token = process.env.DISCORD_BOT_TOKEN;
if (!token || token.startsWith("op://")) {
  console.error("Run through `op run --env-file=.env --` so the secrets resolve.");
  process.exit(1);
}
deploy("--mode", "handlers", "--secrets-file", "config/handlers.secrets.env");
// Reset the gateway object at once instead of letting its open socket keep the old code.
deploy("--durable-objects-code-update-mode", "immediate");
