// The jobs queue: everything that talks to Discord or the AI for an event runs here, one job per
// consumer invocation. The gateway object and the interaction handler only enqueue.
import type { APIChatInputApplicationCommandInteraction, GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import { errorType } from "./ai.ts";
import { handleMessage } from "./chat.ts";
import { dispatch } from "./commands.ts";
import { reply } from "./discord.ts";
import { gateway } from "./gateway.ts";
import { dropLinkReply, unfurl } from "./unfurl.ts";

export type Job =
  | { kind: "chat"; message: GatewayMessageCreateDispatchData; botUserId: string | null }
  | { kind: "unfurl"; message: GatewayMessageCreateDispatchData }
  | { kind: "drop_link_reply"; channelId: string; replyId: string }
  | { kind: "command"; interaction: APIChatInputApplicationCommandInteraction };

/**
 * Queue a job. A rejected send is logged by the caller and never retried: it may still have been
 * delivered, and the claim below would only drop the copy after one of them had posted.
 */
export const enqueue = (env: Env, job: Job) => env.JOBS.send(job);

/** One key per Discord event, so a gateway replay and a queue redelivery claim the same row. */
function claimKey(job: Job) {
  switch (job.kind) {
    case "chat":
    case "unfurl":
      return `${job.kind}:${job.message.id}`;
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
    case "chat":
      return handleMessage(env, job.message, job.botUserId);
    case "unfurl": {
      const replyId = await unfurl(env, job.message);
      // The gateway object remembers it for a day, so an edit or delete of the source can remove it.
      if (replyId) await gateway(env).rememberLinkReply(job.message.id, job.message.channel_id, replyId);
      return;
    }
    case "drop_link_reply":
      return dropLinkReply(env, job.channelId, job.replyId);
    case "command":
      return dispatch(env, job.interaction);
  }
}
