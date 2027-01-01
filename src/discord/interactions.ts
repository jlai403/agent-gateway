import { createPublicKey, verify as verifySig } from "node:crypto";
import { createLogger, type Logger } from "../log";
import type { WorkerClient } from "../worker-client";

const log = createLogger("discord:interactions");

export type DiscordInteractionRoute = {
  host?: string;
  path: string;
};

export type DiscordInteractionHandlerDeps = {
  publicKey: string;
  applicationId: string;
  worker: Pick<WorkerClient, "forwardInteraction">;
  prefix: string;
  defer: boolean;
  deferWindowMs: number;
  log?: Logger;
  fetchImpl?: typeof fetch;
};

export type DiscordInteractionHandler = (request: Request) => Promise<Response>;

export type DiscordInteractions = {
  route: DiscordInteractionRoute;
  handle: DiscordInteractionHandler;
};

const DISCORD_API = "https://discord.com/api/v10";
const MAX_AGE_SECONDS = 300;

function verifySignature(publicKeyHex: string, timestamp: string, body: Uint8Array, signatureHex: string): boolean {
  try {
    const tsBytes = new TextEncoder().encode(timestamp);
    const data = new Uint8Array(tsBytes.length + body.length);
    data.set(tsBytes, 0);
    data.set(body, tsBytes.length);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]);
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    return verifySig(null, Buffer.from(data), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

function interactionUrl(appId: string, token: string): string {
  return `${DISCORD_API}/webhooks/${appId}/${token}/messages/@original`;
}

async function followUp(deps: DiscordInteractionHandlerDeps, appId: string, token: string, body: unknown): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const logger = deps.log ?? log;
  try {
    const res = await fetchImpl(interactionUrl(appId, token), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.warn(`follow-up failed: ${res.status}`, text.slice(0, 300));
    }
  } catch (e) {
    logger.warn("follow-up error", e);
  }
}

export function createDiscordInteractionHandler(deps: DiscordInteractionHandlerDeps): DiscordInteractionHandler {
  const logger = deps.log ?? log;
  return async (request: Request): Promise<Response> => {
    const sig = request.headers.get("x-signature-ed25519");
    const ts = request.headers.get("x-signature-timestamp");
    const raw = await request.arrayBuffer();
    const body = new Uint8Array(raw);

    if (!sig || !ts) return new Response("missing signature", { status: 401 });
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > MAX_AGE_SECONDS) {
      return new Response("stale request", { status: 401 });
    }
    if (!verifySignature(deps.publicKey, ts, body, sig)) {
      return new Response("bad signature", { status: 401 });
    }

    let interaction: any;
    try {
      interaction = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return new Response("bad json", { status: 400 });
    }

    if (interaction?.type === 1) {
      logger.debug("PING");
      return Response.json({ type: 1 });
    }

    const customId = interaction?.data?.custom_id;
    const name = interaction?.data?.name;
    logger.info(`interaction type=${interaction?.type} name=${name ?? "-"} custom_id=${customId ?? "-"}`);

    if (typeof customId === "string" && !customId.startsWith(`${deps.prefix}:`)) {
      return Response.json({ type: 4, data: { content: "Unknown command.", flags: 64 } });
    }

    const appId = deps.applicationId;
    const token = interaction?.token as string;

    if (!deps.defer) {
      const result = await deps.worker.forwardInteraction(interaction);
      if (result && typeof result === "object" && "type" in (result as object)) {
        return Response.json(result);
      }
      return Response.json({ type: 4, data: { content: "No response.", flags: 64 } });
    }

    const deferredType = interaction?.type === 3 ? 6 : 5;
    const syncDeadline = Math.max(0, Math.min(deps.deferWindowMs ?? 1500, 2500));
    const forwardPromise = deps.worker.forwardInteraction(interaction);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), syncDeadline);
    });
    const result = await Promise.race([forwardPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);

    if (result && typeof result === "object" && "type" in (result as object) && ((result as any).type === 8 || (result as any).type === 9)) {
      return Response.json(result);
    }

    void (async () => {
      const r = result ?? (await forwardPromise);
      if (r && typeof r === "object") {
        await followUp(deps, appId, token, r);
      }
    })();

    return Response.json({ type: deferredType });
  };
}
