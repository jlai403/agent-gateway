import { handleMessage, type AgentHealth, type MultiAgentContext } from "./app";
import { intentsFrom, resolveEnv, type AgentConfig, type GatewayConfig } from "./config";
import { DiscordGateway, type ReadyUser } from "./discord/gateway";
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
};

function isBotUser(value: unknown): value is ReadyUser {
  if (typeof value !== "object" || value === null) return false;
  const { id, username } = value as Record<string, unknown>;
  return typeof id === "string" && typeof username === "string";
}

async function waitForBotUser(rest: DiscordRest, logger: Logger): Promise<ReadyUser> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const me = await rest.getMe();
      if (isBotUser(me)) return me;
      logger.warn("GET /users/@me returned a malformed user payload; retrying");
    } catch (err) {
      logger.warn("GET /users/@me failed; retrying", err);
    }
    await Bun.sleep(Math.min(1000 * 2 ** attempt, BACKOFF_CAP_MS));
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
    health: () => ({
      socket: runtime.gateway?.socketState ?? "stopped",
      intents: intentsFrom(config),
      stt: transcribe !== null,
      worker: config.inbound.url,
      botId: runtime.botUser?.id ?? null,
    }),
  };
  return runtime;
}

export async function startAgent(runtime: AgentRuntime): Promise<void> {
  const config = runtime.config;
  const botUser = await waitForBotUser(runtime.rest, runtime.log);
  runtime.botUser = botUser;

  if (config.interactions.enabled && config.discord.applicationIdEnv) {
    try {
      await runtime.rest.putApplicationCommands(resolveEnv(config.discord.applicationIdEnv), config.commands);
      runtime.log.info(`commands synced: ${config.commands.length}`);
    } catch (err) {
      runtime.log.warn("command sync failed", err);
    }
  }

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
        if (!t || !config.events.forward.includes(t)) return;
        if (config.inbound.payload === "chat") {
          if (t !== "MESSAGE_CREATE") return;
          void handleMessage(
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
          );
          return;
        }
        void runtime.worker.forwardEvent(t, d);
      },
    },
  );
  runtime.gateway = gateway;
  gateway.start();
}
