import { handleMessage, type AgentHealth, type MultiAgentContext } from "./app";
import { intentsFrom, resolveEnv, type AgentConfig, type GatewayConfig } from "./config";
import { DiscordGateway, type ReadyUser, type SocketState } from "./discord/gateway";
import type { MessageFilter } from "./discord/messages";
import { DiscordRest } from "./discord/rest";
import { TypingScopes } from "./discord/typing-scopes";
import { createDiscordInteractionHandler, type DiscordInteractions } from "./discord/interactions";
import { createLogger, type Logger } from "./log";
import { createLogShipper } from "./logShip";
import { createTranscriber, type Transcriber } from "./stt";
import { WorkerClient } from "./worker-client";

const BACKOFF_CAP_MS = 30_000;
const DEFAULT_GATEWAY_WS_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

export type AgentRuntime = MultiAgentContext & {
  config: AgentConfig;
  botToken: string;
  log: Logger;
  worker: WorkerClient;
  transcribe: Transcriber | null;
  filter: MessageFilter;
  gateway: DiscordGateway | null;
  botUser: ReadyUser | null;
  accepting: boolean;
  startController: AbortController;
  preSocketStatus: SocketState;
  track<T>(promise: Promise<T>): Promise<T>;
  disable(): void;
  stop(): Promise<void>;
  drain(): Promise<void>;
};

function isBotUser(value: unknown): value is ReadyUser {
  if (typeof value !== "object" || value === null) return false;
  const { id, username } = value as Record<string, unknown>;
  return typeof id === "string" && typeof username === "string";
}

function cancelledError(): Error {
  const err = new Error("agent start cancelled");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw cancelledError();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForBotUser(
  rest: DiscordRest,
  logger: Logger,
  signal: AbortSignal,
  onAttempt: () => void,
  onFailure: () => void,
): Promise<ReadyUser> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(signal);
    onAttempt();
    try {
      const me = await rest.getMe();
      if (isBotUser(me)) return me;
      logger.warn("GET /users/@me returned a malformed user payload; retrying");
    } catch (err) {
      if (signal.aborted) throw cancelledError();
      logger.warn("GET /users/@me failed; retrying", err);
    }
    throwIfAborted(signal);
    onFailure();
    await sleep(Math.min(1000 * 2 ** attempt, BACKOFF_CAP_MS), signal);
  }
}

function buildFilter(config: GatewayConfig): MessageFilter {
  return {
    ignoreBots: config.message.ignoreBots,
    requireMention: config.message.requireMention,
    audioExempt: config.message.audio.mode !== "off",
  };
}

function buildTranscriber(config: GatewayConfig, logger: Logger): Transcriber | null {
  if (config.message.audio.mode !== "transcribe" || !config.message.audio.endpointEnv) return null;
  return createTranscriber(
    { endpoint: resolveEnv(config.message.audio.endpointEnv), apiKey: process.env.STT_API_KEY },
    { log: logger },
  );
}

function buildInteractions(config: GatewayConfig, rest: DiscordRest, worker: WorkerClient, logger: Logger): DiscordInteractions | undefined {
  if (!config.interactions.enabled || !config.discord.publicKeyEnv || !config.discord.applicationIdEnv) return undefined;
  return {
    route: {
      host: config.interactions.host,
      path: config.interactions.path,
    },
    handle: createDiscordInteractionHandler({
      publicKey: resolveEnv(config.discord.publicKeyEnv),
      applicationId: resolveEnv(config.discord.applicationIdEnv),
      worker,
      rest,
      prefix: config.interactions.prefix,
      defer: config.interactions.defer,
      deferWindowMs: config.interactions.deferWindowMs,
      log: logger,
    }),
  };
}

export function createAgentRuntime(config: AgentConfig): AgentRuntime {
  const id = config.id;
  const botToken = resolveEnv(config.discord.tokenEnv);
  const token = resolveEnv(config.inbound.authEnv);
  let sink: ((line: string) => void) | undefined;
  const logOptions = () => ({
    ...(config.logging.level ? { level: config.logging.level } : {}),
    ...(config.logging.ship ? { sink: (line: string) => sink?.(line) } : {}),
  });
  const logger = createLogger(`agent:${id}`, logOptions());
  const rest = new DiscordRest({ token: botToken, apiBase: process.env.DISCORD_API_BASE || undefined });
  const worker = new WorkerClient({
    baseUrl: config.inbound.url,
    token,
    timeoutMs: config.inbound.timeoutMs,
    retry: config.inbound.retry,
    log: logger,
  });
  if (config.logging.ship) {
    const shipper = createLogShipper({
      send: (lines) => worker.shipLogs(lines),
      onError: (message) => console.error(JSON.stringify({ t: new Date().toISOString(), level: "warn", scope: "logShip", msg: message })),
    });
    sink = (line) => shipper.push(line);
  }
  const transcribe = buildTranscriber(config, createLogger(`agent:${id}:stt`, logOptions()));
  const filter = buildFilter(config);
  const typingScopes = new TypingScopes(rest, config.typing.intervalMs, logger);
  const interactions = buildInteractions(config, rest, worker, createLogger(`agent:${id}:interactions`, logOptions()));
  const startController = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  let stopping: Promise<void> | null = null;

  const status = (): SocketState => {
    if (!runtime.accepting) return "stopped";
    if (runtime.gateway) return runtime.gateway.socketState;
    return runtime.preSocketStatus;
  };

  let runtime!: AgentRuntime;
  runtime = {
    config,
    id,
    botToken,
    token,
    log: logger,
    rest,
    worker,
    transcribe,
    filter,
    typingScopes,
    interactions,
    gateway: null,
    botUser: null,
    accepting: true,
    startController,
    preSocketStatus: "connecting",
    health: (): AgentHealth => ({
      socket: status(),
      status: status(),
      intents: intentsFrom(config),
      stt: transcribe !== null,
      worker: config.inbound.url,
      botId: runtime.botUser?.id ?? null,
    }),
    track<T>(promise: Promise<T>): Promise<T> {
      const tracked = promise
        .catch((err): T => {
          if (runtime.accepting) runtime.log.error("agent task failed", err);
          else runtime.log.debug(`stopped agent task failed: ${err instanceof Error ? err.message : String(err)}`);
          return undefined as T;
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
      return tracked;
    },
    disable(): void {
      if (!runtime.accepting) return;
      runtime.accepting = false;
      if (!startController.signal.aborted) startController.abort();
    },
    stop(): Promise<void> {
      runtime.disable();
      if (!stopping) {
        stopping = (async () => {
          const gateway = runtime.gateway;
          if (gateway) {
            try {
              await gateway.stop();
            } catch (err) {
              runtime.log.warn("failed to close discord socket", err);
            }
          }
          runtime.typingScopes?.stopAll();
        })();
      }
      return stopping;
    },
    drain(): Promise<void> {
      return (async () => {
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
      })();
    },
  };
  return runtime;
}

export async function startAgent(runtime: AgentRuntime, signal: AbortSignal = runtime.startController.signal): Promise<void> {
  throwIfAborted(signal);
  const config = runtime.config;
  const botUser = await waitForBotUser(
    runtime.rest,
    runtime.log,
    signal,
    () => {
      runtime.preSocketStatus = "connecting";
    },
    () => {
      runtime.preSocketStatus = "backoff";
    },
  );
  throwIfAborted(signal);
  runtime.botUser = botUser;

  if (config.interactions.enabled && config.discord.applicationIdEnv) {
    try {
      await runtime.rest.putApplicationCommands(resolveEnv(config.discord.applicationIdEnv), config.commands);
      runtime.log.info(`commands synced: ${config.commands.length}`);
    } catch (err) {
      if (signal.aborted) throw cancelledError();
      runtime.log.warn("command sync failed", err);
    }
  }
  throwIfAborted(signal);

  const gateway = new DiscordGateway(
    {
      token: runtime.botToken,
      intents: intentsFrom(config),
      url: process.env.DISCORD_GATEWAY_URL || DEFAULT_GATEWAY_WS_URL,
      presence: config.presence,
      log: runtime.log,
    },
    {
      onMessage: (d, t) => {
        if (!runtime.accepting || signal.aborted) return;
        if (!t || !config.events.forward.includes(t)) return;
        if (config.inbound.payload === "chat") {
          if (t !== "MESSAGE_CREATE") return;
          runtime.track(
            handleMessage(
              {
                rest: runtime.rest,
                worker: runtime.worker,
                log: runtime.log,
                botUserId: botUser.id,
                transcribe: runtime.transcribe,
                filter: runtime.filter,
                typingEnabled: config.typing.enabled,
                voicePrefix: config.message.audio.prefix,
              },
              d,
              t,
            ),
          );
          return;
        }
        runtime.track(runtime.worker.forwardEvent(t, d));
      },
    },
  );
  throwIfAborted(signal);
  runtime.gateway = gateway;
  gateway.start();
}
