import { Hono, type Context } from "hono";

import type { DiscordRest } from "./discord/rest";
import { classifyMessage, type InboundMessage, type MessageFilter, DEFAULT_MESSAGE_FILTER } from "./discord/messages";
import { startTypingTicker } from "./discord/typing";
import { TypingScopes } from "./discord/typing-scopes";
import type { DiscordInteractions } from "./discord/interactions";
import { ConflictError, ValidationError } from "./errors";
import type { Logger } from "./log";
import { getOpenApiDocument } from "./openapi";
import type { AgentAdmin, AgentContextSource, AgentDocument } from "./registry";
import type { AgentRecord } from "./store";
import type { Transcriber } from "./stt";
import type { WorkerClient } from "./worker-client";

const CHAT_ID_PREFIX = "discord:";

export type AgentHealth = {
  socket: string;
  status?: string;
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
  interactions?: DiscordInteractions;
  health: () => AgentHealth;
};

export type MultiAppOptions = {
  version?: string;
  admin?: AgentAdmin;
};

type ContextSource = MultiAgentContext[] | AgentContextSource;

type RouteContext = Pick<MultiAgentContext, "token" | "rest" | "typingScopes">;

function bearer(request: Request): string {
  const auth = request.headers.get("Authorization") ?? "";
  return auth.replace(/^Bearer\s+/i, "").trim();
}

function authFailure(c: Context, ctx: RouteContext): Response | null {
  const token = bearer(c.req.raw);
  if (!token || token !== ctx.token) return c.json({ error: "unauthorized" }, 401);
  return null;
}

async function readBody(c: Context): Promise<unknown> {
  return await c.req.json().catch(() => null);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function contextList(source: ContextSource): MultiAgentContext[] {
  return Array.isArray(source) ? source : source.list();
}

function contextGet(source: ContextSource, id: string): MultiAgentContext | undefined {
  if (!Array.isArray(source)) return source.get(id);
  return source.find((ctx) => ctx.id === id);
}

function isAgentAdmin(value: unknown): value is AgentAdmin {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<AgentAdmin>;
  return (
    typeof candidate.listAgents === "function" &&
    typeof candidate.getAgent === "function" &&
    typeof candidate.putAgent === "function" &&
    typeof candidate.deleteAgent === "function" &&
    typeof candidate.importAgents === "function"
  );
}

function agentContext(c: Context, source: ContextSource): MultiAgentContext | undefined {
  return contextGet(source, c.req.param("id") ?? "");
}

function serializeRecord(record: AgentRecord): AgentDocument {
  return {
    id: record.id,
    config: record.config,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function adminError(c: Context, err: unknown): Response {
  if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
  if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
}

function registerAgentRoutes(app: Hono, source: ContextSource): void {
  app.post("/agents/:id/send", async (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isSendBody(body)) return c.json({ error: "POST /agents/:id/send requires { chatId, body }" }, 400);
    try {
      const msg = await ctx.rest.sendMessage(channelIdOf(body.chatId), body.body);
      return c.json({ sent: true, messageId: (msg as { id?: string })?.id ?? null });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.patch("/agents/:id/messages/:channelId/:messageId", async (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isObject(body)) return c.json({ error: "bad body" }, 400);
    try {
      await ctx.rest.editMessage(c.req.param("channelId"), c.req.param("messageId"), body as { content?: string; components?: unknown });
      return c.json({ edited: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/agents/:id/react", async (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isObject(body)) return c.json({ error: "bad body" }, 400);
    const { channelId, messageId, emoji } = body;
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
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isObject(body)) return c.json({ error: "bad body" }, 400);
    const { channelId } = body;
    if (typeof channelId !== "string") return c.json({ error: "requires { channelId }" }, 400);
    try {
      await ctx.rest.triggerTyping(channelId);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: errorText(err) }, 502);
    }
  });

  app.post("/agents/:id/work", async (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isObject(body)) return c.json({ error: "bad body" }, 400);
    const { channelId, requestId } = body;
    if (typeof channelId !== "string" || typeof requestId !== "string") {
      return c.json({ error: "requires { channelId, requestId }" }, 400);
    }
    ctx.typingScopes?.start(channelId, requestId);
    return c.json({ ok: true });
  });

  app.post("/agents/:id/done", async (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    const body = await readBody(c);
    if (!isObject(body)) return c.json({ error: "bad body" }, 400);
    const { requestId, channelId } = body;
    if (typeof requestId !== "string") return c.json({ error: "requires { requestId }" }, 400);
    if (ctx.typingScopes) ctx.typingScopes.stop(typeof channelId === "string" ? channelId : "", requestId);
    return c.json({ ok: true });
  });
}

function registerAdminRoutes(app: Hono, admin: AgentAdmin): void {
  app.get("/admin/openapi.json", (c) => c.json(getOpenApiDocument()));

  app.get("/admin/agents", (c) => c.json({ agents: admin.listAgents().map(serializeRecord) }));

  app.get("/admin/agents/:id", (c) => {
    const record = admin.getAgent(c.req.param("id"));
    if (!record) return c.json({ error: "not found" }, 404);
    return c.json(serializeRecord(record));
  });

  app.put("/admin/agents/:id", async (c) => {
    const body = await readBody(c);
    if (body === null) return c.json({ error: "invalid JSON body" }, 400);
    try {
      const result = await admin.putAgent(c.req.param("id"), body);
      return c.json(serializeRecord(result.record), result.created ? 201 : 200);
    } catch (err) {
      return adminError(c, err);
    }
  });

  app.delete("/admin/agents/:id", async (c) => {
    try {
      const deleted = await admin.deleteAgent(c.req.param("id"));
      if (!deleted) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: true, id: c.req.param("id") });
    } catch (err) {
      return adminError(c, err);
    }
  });

  app.post("/admin/import", async (c) => {
    const body = await readBody(c);
    if (body === null) return c.json({ error: "invalid JSON body" }, 400);
    try {
      const records = await admin.importAgents(body);
      return c.json({ imported: records.map((record) => record.id), agents: records.map(serializeRecord) });
    } catch (err) {
      return adminError(c, err);
    }
  });
}

export function createMultiAgentApp(source: ContextSource, opts: MultiAppOptions = {}): Hono {
  const app = new Hono();
  const version = opts.version ?? "dev";
  const sha = process.env.GIT_SHA ?? null;

  app.get("/health", (c) =>
    c.json({
      ok: true,
      version,
      sha,
      agents: contextList(source).map((ctx) => ({ id: ctx.id, ...ctx.health() })),
    }),
  );

  const admin = opts.admin ?? (isAgentAdmin(source) ? source : undefined);
  if (admin) registerAdminRoutes(app, admin);

  app.get("/agents/:id/health", (c) => {
    const ctx = agentContext(c, source);
    if (!ctx) return c.json({ error: "not found" }, 404);
    const denied = authFailure(c, ctx);
    if (denied) return denied;
    return c.json({ ok: true, id: ctx.id, version, sha, ...ctx.health() });
  });
  registerAgentRoutes(app, source);

  return app;
}

export function createPublicInteractionsApp(source: ContextSource): Hono {
  const app = new Hono();

  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const host = (c.req.header("host") ?? url.host).split(":")[0].toLowerCase();
    const path = url.pathname;
    const ctx = contextList(source).find((candidate) => {
      const route = candidate.interactions?.route;
      return route !== undefined && route.host?.toLowerCase() === host && route.path === path;
    });
    if (!ctx?.interactions) return c.json({ error: "not found" }, 404);
    if (c.req.method !== "POST") return c.json({ error: "method not allowed" }, 405);
    return ctx.interactions.handle(c.req.raw);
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
