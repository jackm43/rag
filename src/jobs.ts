// The jobs queue: work that is not latency-sensitive and must outlive its sender, one job per
// consumer invocation. Chat and link replies go to ragbot-handlers instead (src/handlers.ts),
// because the queue takes seconds to deliver.
import type { APIChatInputApplicationCommandInteraction } from "discord-api-types/v10";
import { errorType } from "./ai.ts";
import { dispatch } from "./commands.ts";
import { reply } from "./discord.ts";
import { dropLinkReply } from "./unfurl.ts";

export type Job =
  | { kind: "drop_link_reply"; channelId: string; replyId: string }
  | { kind: "command"; interaction: APIChatInputApplicationCommandInteraction };

/**
 * Queue a job. A rejected send is logged by the caller and never retried: it may still have been
 * delivered, and the claim below would only drop the copy after one of them had posted.
 */
export const enqueue = (env: Env, job: Job) => env.JOBS.send(job);

/** One key per Discord event, so a queue redelivery claims the same row. */
function claimKey(job: Job) {
  switch (job.kind) {
    case "drop_link_reply":
      return `drop_link_reply:${job.replyId}`;
    case "command":
      return `command:${job.interaction.id}`;
  }
}

/**
 * The queue consumer (batches of one). Each message is acked before its job runs: an acked
 * message is never redelivered, even if this invocation then fails or exceeds a limit, so a job
 * that may have posted is never retried. Queues retries only messages whose invocation died
 * before the ack, which never started. Delivery is still at least once in rare cases, so the
 * job's key is claimed in D1 first; a failed claim drops the job (at most once).
 */
export async function consume(batch: MessageBatch<Job>, env: Env) {
  for (const message of batch.messages) {
    message.ack();
    const job = message.body;
    let claimed: boolean;
    try {
      claimed = await claim(env, claimKey(job));
    } catch (caught) {
      console.error(`job_claim_failed kind=${job.kind} error_type=${errorType(caught)}`);
      // A deferred command would otherwise show "thinking" until its token expires.
      if (job.kind === "command") await reply(job.interaction, "Could not run that command. Try again.").catch(() => false);
      continue;
    }
    if (!claimed) continue;
    try {
      await run(env, job);
    } catch (caught) {
      console.error(`job_failed kind=${job.kind} error_type=${errorType(caught)}`);
    }
  }
}

async function claim(env: Env, key: string) {
  const row = await env.DB.prepare(
    "INSERT INTO job_claims (key, claimed_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key",
  )
    .bind(key, new Date().toISOString())
    .first();
  return row !== null;
}

async function run(env: Env, job: Job) {
  switch (job.kind) {
    case "drop_link_reply":
      return dropLinkReply(env, job.channelId, job.replyId);
    case "command":
      return dispatch(env, job.interaction);
  }
}
