// The Worker side of the gateway relay. The gateway object filters, claims and relays events here
// over loopback RPC (`ctx.exports.Handlers`); each call is its own Worker invocation with its own
// CPU limit, so slow or failing handlers never hold up the socket.
import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import { WorkerEntrypoint } from "cloudflare:workers";
import { errorType } from "./ai.ts";
import { handleMessage } from "./chat.ts";
import { dispatch } from "./commands.ts";
import { dropLinkReply, unfurl } from "./unfurl.ts";

/**
 * Every method does its work before returning: the caller's pending call is what keeps the
 * invocation alive, so nothing here uses `waitUntil`. Handler errors are logged here; a rejection
 * the gateway sees means the call itself failed.
 */
export class Handlers extends WorkerEntrypoint<Env> {
  /** A claimed MESSAGE_CREATE that may address Ragbot. */
  async chat(message: GatewayMessageCreateDispatchData, botUserId: string | null) {
    try {
      await handleMessage(this.env, message, botUserId);
    } catch (caught) {
      console.error(`chat_failed error_type=${errorType(caught)}`);
    }
  }

  /** A claimed MESSAGE_CREATE with links to fix; returns the link reply's ID for the gateway to remember. */
  async unfurl(message: GatewayMessageCreateDispatchData) {
    try {
      return await unfurl(this.env, message);
    } catch (caught) {
      console.error(`unfurl_failed error_type=${errorType(caught)}`);
      return null;
    }
  }

  /** Delete a remembered link reply after its source was deleted or lost its links. */
  async dropLinkReply(channelId: string, replyId: string) {
    try {
      await dropLinkReply(this.env, channelId, replyId);
    } catch (caught) {
      console.error(`unfurl_delete_failed error_type=${errorType(caught)}`);
    }
  }

  /** A deferred slow command, handed over by the gateway so it can outlive the interaction's waitUntil. */
  async command(interaction: Parameters<typeof dispatch>[1]) {
    await dispatch(this.env, interaction);
  }
}
