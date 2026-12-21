import { Hono } from "hono";

import type { DiscordRest } from "./discord/rest";
import { classifyMessage, type InboundMessage, type MessageFilter, DEFAULT_MESSAGE_FILTER } from "./discord/messages";
import { startTypingTicker } from "./discord/typing";
import { TypingScopes } from "./discord/typing-scopes";
import { handleInteraction, type InteractionDeps } from "./interactions";
import type { Logger } from "./log";
import type { Transcriber } from "./stt";
import type { WorkerClient } from "./worker-client";

const CHAT_ID_PREFIX = "discord:";

export type AppDeps = {
  rest: DiscordRest;
  token: string;
  version?: string;
  sttConfigured?: boolean;
  typingScopes?: TypingScopes;
  interactions?: InteractionDeps;
};

export type AgentHealth = {
  socket: string;
  intents: number;
  stt: boolean;
  worker: string;
  botId: string | null;
};

export type MultiAgentContext = {
  id: string;
  token: string;
  rest: DiscordRest;
  typingScopes?: TypingScopes;
  interactions?: InteractionDeps;
  health: () => AgentHealth;
};

export type MultiAppOptions = {
  version?: string;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({ ok: true, version: deps.version ?? "dev", sha: process.env.GIT_SHA ?? null, stt: deps.sttConfigured === true }),
  );

  app.post("/send", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const body = await c.req.json().catch(() => null);
    if (!isSendBody(body)) {
      return c.json({ error: "POST /send requires { chatId, body }" }, 400);
    }
    try {
      const msg = await deps.rest.sendMessage(channelIdOf(body.chatId), body.body);
      return c.json({ sent: true, messageId: (msg as any)?.id ?? null });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.patch("/messages/:channelId/:messageId", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    try {
      await deps.rest.editMessage(c.req.param("channelId"), c.req.param("messageId"), body as { content?: string; components?: unknown });
      return c.json({ edited: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/react", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId, messageId, emoji } = body as Record<string, unknown>;
    if (typeof channelId !== "string" || typeof messageId !== "string" || typeof emoji !== "string") {
      return c.json({ error: "requires { channelId, messageId, emoji }" }, 400);
    }
    try {
      await deps.rest.addReaction(channelId, messageId, emoji);
      return c.json({ reacted: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/typing", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId } = body as Record<string, unknown>;
    if (typeof channelId !== "string") return c.json({ error: "requires { channelId }" }, 400);
    try {
      await deps.rest.triggerTyping(channelId);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/work", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId, requestId } = body as Record<string, unknown>;
    if (typeof channelId !== "string" || typeof requestId !== "string") {
      return c.json({ error: "requires { channelId, requestId }" }, 400);
    }
    deps.typingScopes?.start(channelId, requestId);
    return c.json({ ok: true });
  });

  app.post("/done", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== deps.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { requestId, channelId } = body as Record<string, unknown>;
    if (typeof requestId !== "string") return c.json({ error: "requires { requestId }" }, 400);
    if (deps.typingScopes) deps.typingScopes.stop(typeof channelId === "string" ? channelId : "", requestId);
    return c.json({ ok: true });
  });

  if (deps.interactions) {
    app.post(deps.interactions.path ?? "/interactions", async (c) => {
      const res = await handleInteraction(deps.interactions!, c.req.raw);
      return res;
    });
  }

  return app;
}

function bearer(request: Request): string {
  const auth = request.headers.get("Authorization") ?? "";
  return auth.replace(/^Bearer\s+/i, "").trim();
}

function findContext(contexts: MultiAgentContext[], id: string): MultiAgentContext | undefined {
  return contexts.find((ctx) => ctx.id === id);
}

export function createMultiAgentApp(contexts: MultiAgentContext[], opts: MultiAppOptions = {}): Hono {
  const app = new Hono();
  const version = opts.version ?? "dev";
  const sha = process.env.GIT_SHA ?? null;

  app.get("/health", (c) =>
    c.json({
      ok: true,
      version,
      sha,
      agents: contexts.map((ctx) => ({ id: ctx.id, ...ctx.health() })),
    }),
  );

  app.get("/agents/:id/health", (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    return c.json({ ok: true, id: ctx.id, version, sha, ...ctx.health() });
  });

  app.post("/agents/:id/send", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (!isSendBody(body)) return c.json({ error: "POST /agents/:id/send requires { chatId, body }" }, 400);
    try {
      const msg = await ctx.rest.sendMessage(channelIdOf(body.chatId), body.body);
      return c.json({ sent: true, messageId: (msg as any)?.id ?? null });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.patch("/agents/:id/messages/:channelId/:messageId", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    try {
      await ctx.rest.editMessage(c.req.param("channelId"), c.req.param("messageId"), body as { content?: string; components?: unknown });
      return c.json({ edited: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/agents/:id/react", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId, messageId, emoji } = body as Record<string, unknown>;
    if (typeof channelId !== "string" || typeof messageId !== "string" || typeof emoji !== "string") {
      return c.json({ error: "requires { channelId, messageId, emoji }" }, 400);
    }
    try {
      await ctx.rest.addReaction(channelId, messageId, emoji);
      return c.json({ reacted: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/agents/:id/typing", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId } = body as Record<string, unknown>;
    if (typeof channelId !== "string") return c.json({ error: "requires { channelId }" }, 400);
    try {
      await ctx.rest.triggerTyping(channelId);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/agents/:id/work", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { channelId, requestId } = body as Record<string, unknown>;
    if (typeof channelId !== "string" || typeof requestId !== "string") {
      return c.json({ error: "requires { channelId, requestId }" }, 400);
    }
    ctx.typingScopes?.start(channelId, requestId);
    return c.json({ ok: true });
  });

  app.post("/agents/:id/done", async (c) => {
    const ctx = findContext(contexts, c.req.param("id"));
    if (!ctx) return c.json({ error: "not found" }, 404);
    if (bearer(c.req.raw) !== ctx.token) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body !== "object" || body === null) return c.json({ error: "bad body" }, 400);
    const { requestId, channelId } = body as Record<string, unknown>;
    if (typeof requestId !== "string") return c.json({ error: "requires { requestId }" }, 400);
    if (ctx.typingScopes) ctx.typingScopes.stop(typeof channelId === "string" ? channelId : "", requestId);
    return c.json({ ok: true });
  });

  return app;
}

export function createPublicInteractionsApp(contexts: MultiAgentContext[]): Hono {
  const app = new Hono();

  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const host = (c.req.header("host") ?? url.host).split(":")[0].toLowerCase();
    const path = url.pathname;
    const ctx = contexts.find(
      (candidate) =>
        candidate.interactions?.host?.toLowerCase() === host &&
        (candidate.interactions.path ?? "/interactions") === path,
    );
    if (!ctx?.interactions) return c.json({ error: "not found" }, 404);
    if (c.req.method !== "POST") return c.json({ error: "method not allowed" }, 405);
    return handleInteraction(ctx.interactions, c.req.raw);
  });

  return app;
}

export type HandleMessageDeps = {
  rest: DiscordRest;
  worker: WorkerClient;
  log: Logger;
  botUserId: string;
  transcribe: Transcriber | null;
  filter?: MessageFilter;
  typingEnabled?: boolean;
  voicePrefix?: string;
  startTicker?: typeof startTypingTicker;
};

export const TRANSCRIBE_FAILED = "I couldn't transcribe that voice note — could you type it instead? 🎙️";

export async function handleMessage(deps: HandleMessageDeps, d: unknown, t?: string): Promise<void> {
  if (t !== "MESSAGE_CREATE") {
    deps.log.debug(`ignoring a ${t ?? "untyped"} dispatch; only MESSAGE_CREATE starts a turn`);
    return;
  }
  const classified = classifyMessage(d, deps.botUserId, deps.filter ?? DEFAULT_MESSAGE_FILTER);
  if (!classified.ok) {
    const line = `dropped: ${classified.reason}${
      classified.attachments.length > 0 ? `, attachments: [${classified.attachments.join(", ")}]` : ""
    }`;
    if (classified.attachments.some((type) => type.startsWith("audio/"))) deps.log.warn(line);
    else deps.log.debug(line);
    return;
  }
  const msg = classified.msg;

  const channelId = channelIdOf(msg.chatId);
  const stopTyping =
    deps.typingEnabled === false ? (): void => {} : (deps.startTicker ?? startTypingTicker)(deps.rest, channelId);
  try {
    const turnInput = await toTurnInput(deps, msg);
    if (!turnInput) return;

    const turn = await deps.worker.runTurn(turnInput);
    if (typeof turn.text === "string" && turn.text.trim()) {
      await deps.rest.sendMessage(channelId, turn.text);
    } else if (turn.error !== undefined && !turn.retryable) {
      await deps.rest.sendMessage(channelId, `Something went wrong: ${turn.error}`);
    } else if (turn.retryable) {
      deps.log.warn(`worker not ready for ${msg.chatId}: ${turn.error}`);
    } else {
      deps.log.warn(`worker turn for ${msg.chatId} returned neither text nor error`);
    }
  } finally {
    stopTyping();
  }
}

async function toTurnInput(deps: HandleMessageDeps, msg: InboundMessage): Promise<InboundMessage | null> {
  if (!msg.attachment) return msg;
  const transcript = deps.transcribe ? await deps.transcribe(msg.attachment) : null;
  if (!transcript) {
    await deps.rest.sendMessage(channelIdOf(msg.chatId), TRANSCRIBE_FAILED);
    return null;
  }
  deps.log.info(`transcribed a voice note (${transcript.length} chars)`);
  return { chatId: msg.chatId, speaker: msg.speaker, text: `${deps.voicePrefix ?? "[voice note] "}${transcript}` };
}

type SendBody = { chatId: string; body: string };

function isSendBody(value: unknown): value is SendBody {
  if (typeof value !== "object" || value === null) return false;
  const { chatId, body } = value as Record<string, unknown>;
  return typeof chatId === "string" && typeof body === "string";
}

function channelIdOf(chatId: string): string {
  return chatId.startsWith(CHAT_ID_PREFIX) ? chatId.slice(CHAT_ID_PREFIX.length) : chatId;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
