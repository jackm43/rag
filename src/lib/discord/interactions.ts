// Discord interaction request verification: Ed25519 over the timestamp plus the exact body.
import type { APIInteraction, InteractionResponseType, InteractionType } from "discord-api-types/v10";

// discord-api-types is type-only here, so the values Ragbot uses are mirrored and checked against it.
export const InteractionTypes = { PING: 1, APPLICATION_COMMAND: 2 } as const satisfies Record<string, InteractionType>;
export const InteractionResponseTypes = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
} as const satisfies Record<string, InteractionResponseType>;

// Real interactions are a few KB. This route is public, so anything far larger is refused while
// streaming, before it is buffered or hashed.
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Read a signed interaction request. Returns 413 for a body over MAX_BODY_BYTES, 401 for a bad
 * or stale signature (checked before anything is parsed), 400 for an unparseable body, or the
 * parsed interaction.
 */
export async function readInteraction(request: Request, publicKey: string): Promise<APIInteraction | 400 | 401 | 413> {
  const body = await readCapped(request);
  if (!body) return 413;
  if (!(await verified(request.headers, body, publicKey))) return 401;
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return 400;
  }
}

async function readCapped(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function verified(headers: Headers, body: Uint8Array, publicKey: string) {
  const signature = headers.get("x-signature-ed25519");
  const timestamp = headers.get("x-signature-timestamp");
  if (!publicKey || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hex(publicKey), "Ed25519", false, ["verify"]);
    const message = await new Blob([timestamp, body]).arrayBuffer();
    return await crypto.subtle.verify("Ed25519", key, hex(signature), message);
  } catch {
    return false;
  }
}

function hex(value: string) {
  if (!/^(?:[\da-f]{2})+$/i.test(value)) throw new Error("invalid hex");
  return Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
}
