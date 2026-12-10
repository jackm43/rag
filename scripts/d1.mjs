// Run `cf d1` against the `DB` database from cloudflare.config.ts, so its ID lives in one place.
// `cf d1` takes database IDs, not names or bindings.
//   node scripts/d1.mjs migrate [--local]          apply migrations/
//   node scripts/d1.mjs settings:init [--local]    create the AI settings row unless one exists
//   node scripts/d1.mjs raw --sql "..." [--local]  any other `cf d1 <command> <id> [args]`
// cf runs under this Node with an argument list, never through a shell, so it works the same on
// Windows. `cf d1 raw` (the query command that also works `--local`) has no file input, so the
// settings document goes as a bound parameter in one `--body` argument, not spliced into SQL.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import config from "../cloudflare.config.ts";
import { parseSettings } from "../src/settings.ts";

const databaseId = config.worker.env.DB.id;
const [command, ...args] = process.argv.slice(2);

function cf(...argv) {
  const bin = createRequire(import.meta.url).resolve("cf/package.json").replace(/package\.json$/, "bin/cf");
  const { status } = spawnSync(process.execPath, [bin, ...argv], { stdio: "inherit" });
  process.exit(status ?? 1);
}

function settingsRow() {
  const read = (name) => readFileSync(new URL(`../config/ai/${name}`, import.meta.url), "utf8");
  const { chat, image } = JSON.parse(read("settings.json"));
  const revision = crypto.randomUUID().replaceAll("-", "");
  const settings = parseSettings({
    schemaVersion: 3,
    revision,
    updatedAt: new Date().toISOString(),
    chat: { ...chat, prompt: read("chat-system-prompt.md") },
    image,
  });
  return [revision, JSON.stringify(settings)];
}

if (!command) throw new Error("usage: node scripts/d1.mjs <migrate | settings:init | cf d1 command> [args]");
if (command === "migrate") cf("d1", "migrations", "apply", databaseId, ...args);
else if (command === "settings:init") {
  const [revision, document] = settingsRow();
  const sql = "INSERT INTO ai_runtime_settings (id, revision, document) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING";
  cf("d1", "raw", databaseId, "--body", JSON.stringify({ sql, params: [revision, document] }), ...args);
} else cf("d1", command, databaseId, ...args);
