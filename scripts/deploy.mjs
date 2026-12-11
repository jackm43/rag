// Deploy ragbot-handlers, then ragbot-worker, which binds to it. Other arguments (such as
// --dry-run) go to both. cf starts without a shell, so this works the same on Windows.
//   pnpm run deploy [--dry-run]          code only; the Workers keep their secrets
//   pnpm run secrets:sync [--dry-run]    the same, also uploading secrets from 1Password
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const bin = createRequire(import.meta.url).resolve("cf/package.json").replace(/package\.json$/, "bin/cf");
const args = process.argv.slice(2).filter((arg) => arg !== "--secrets");
const withSecrets = args.length < process.argv.length - 2;

// `--secrets` (`secrets:sync`, under `op run`) uploads each Worker's secrets with the deploy:
// config/*.secrets.env name them with empty values, and the process values override those, so
// nothing resolved is written anywhere. Refuse to run without them, or an empty or unresolved
// value would be uploaded.
if (withSecrets) {
  for (const name of ["DISCORD_BOT_TOKEN", "DISCORD_PUBLIC_KEY", "GATEWAY_CONTROL_TOKEN"]) {
    const value = process.env[name];
    if (!value || value.startsWith("op://")) {
      console.error(`${name} is not resolved. Use \`pnpm run secrets:sync\`, which runs under \`op run\`.`);
      process.exit(1);
    }
  }
}

function deploy(secretsFile, ...flags) {
  const secrets = withSecrets ? ["--secrets-file", secretsFile] : [];
  const { status } = spawnSync(process.execPath, [bin, "deploy", ...flags, ...secrets, ...args], { stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
}

deploy("config/handlers.secrets.env", "--mode", "handlers");
// Reset the gateway object at once instead of letting its open socket keep the old code.
deploy("config/worker.secrets.env", "--durable-objects-code-update-mode", "immediate");
