// ragbot-handlers (`--mode handlers` in cloudflare.config.ts): the gateway object calls this Worker over a
// service binding for latency-sensitive gateway events. It runs in its own isolate with its own
// limits, so handlers cannot take the socket down, and the call adds milliseconds where the
// jobs queue adds seconds.
import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import { WorkerEntrypoint } from "cloudflare:workers";
import { errorType } from "./ai.ts";
import { handleMessage } from "./chat.ts";
import { unfurl } from "./unfurl.ts";

/**
 * Every method finishes its work before returning: the gateway object's pending call is what
 * keeps this invocation alive. Errors are logged here, so a rejection the object sees means the
 * call itself failed.
 */
export default class Handlers extends WorkerEntrypoint<Env> {
  // Cloudflare rejects a Worker with no event handler. This one has no routes or workers.dev
  // URL, so nothing reaches it except the service binding.
  async fetch() {
    return new Response(null, { status: 404 });
  }

  /** A claimed MESSAGE_CREATE that may address Ragbot. */
  async chat(message: GatewayMessageCreateDispatchData, botUserId: string | null) {
    try {
      await handleMessage(this.env, message, botUserId);
    } catch (caught) {
      console.error(`chat_failed error_type=${errorType(caught)}`);
    }
  }

  /** A claimed MESSAGE_CREATE with links to fix; returns the link reply's ID for the object to remember. */
  async unfurl(message: GatewayMessageCreateDispatchData) {
    try {
      return await unfurl(this.env, message);
    } catch (caught) {
      console.error(`unfurl_failed error_type=${errorType(caught)}`);
      return null;
    }
  }
}
