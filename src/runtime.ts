import { handleMessage, type AgentHealth, type MultiAgentContext } from "./app";
import { syncCommands } from "./commands";
import { intentsFrom, secret, type AgentConfig, type GatewayConfig } from "./config";
import { DiscordGateway, type ReadyUser } from "./discord/gateway";
import type { MessageFilter } from "./discord/messages";
import { DiscordRest } from "./discord/rest";
import { TypingScopes } from "./discord/typing-scopes";
import type { InteractionDeps } from "./interactions";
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
    { endpoint: secret(config, config.message.audio.endpointEnv), apiKey: process.env.STT_API_KEY },
    { log: logger },
  );
}

function buildInteractions(config: GatewayConfig, token: string, logger: Logger): InteractionDeps | undefined {
  if (!config.interactions.enabled || !config.discord.publicKeyEnv || !config.discord.applicationIdEnv) return undefined;
  return {
    publicKey: secret(config, config.discord.publicKeyEnv),
    applicationId: secret(config, config.discord.applicationIdEnv),
    host: config.interactions.host,
    consumerUrl: config.inbound.url,
    consumerToken: token,
    prefix: config.interactions.prefix,
    path: config.interactions.path,
    interactionsUrl: config.interactions.url,
    defer: config.interactions.defer,
    deferWindowMs: config.interactions.deferWindowMs,
    timeoutMs: config.inbound.timeoutMs,
    log: logger,
  };
}

function createLogSink(config: AgentConfig, token: string): ((line: string) => void) | undefined {
  if (!config.logging.shipUrl) return undefined;
  const shipper = createLogShipper({
    url: config.logging.shipUrl,
    token,
    onError: (message) => console.error(JSON.stringify({ t: new Date().toISOString(), level: "warn", scope: "logShip", msg: message })),
  });
  return (line) => shipper.push(line);
}

async function forwardEvent(runtime: AgentRuntime, t: string, d: unknown): Promise<void> {
  const config = runtime.config;
  const channelId = (d as { channel_id?: string } | null)?.channel_id;
  const guildId = (d as { guild_id?: string } | null)?.guild_id;
  const body = { type: t, channelId, guildId, event: d };
  const retry = config.inbound.retry;
  for (let i = 0; i < retry.attempts; i += 1) {
    try {
      const res = await fetch(config.inbound.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${runtime.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.inbound.timeoutMs),
      });
      if (res.ok) return;
      if (res.status === 404 || res.status === 502) {
        runtime.log.warn(`consumer not ready (${res.status}) for ${t}`);
        return;
      }
      runtime.log.warn(`consumer returned ${res.status} for ${t}`);
      return;
    } catch (err) {
      runtime.log.warn(`forward ${t} failed (attempt ${i + 1}/${retry.attempts})`, err);
      if (i < retry.attempts - 1) await Bun.sleep(retry.backoffMs);
    }
  }
}

export function createAgentRuntime(config: AgentConfig): AgentRuntime {
  const id = config.id;
  const botToken = secret(config, config.discord.tokenEnv);
  const token = secret(config, config.inbound.authEnv);
  const sink = createLogSink(config, token);
  const logger = createLogger(`agent:${id}`, { sink });
  const rest = new DiscordRest({ token: botToken, apiBase: process.env.DISCORD_API_BASE || undefined });
  const worker = new WorkerClient({ url: config.inbound.url, token, timeoutMs: config.inbound.timeoutMs });
  const transcribe = buildTranscriber(config, createLogger(`agent:${id}:stt`, { sink }));
  const filter = buildFilter(config);
  const typingScopes = new TypingScopes(rest, config.typing.intervalMs, logger);
  const interactions = buildInteractions(config, token, createLogger(`agent:${id}:interactions`, { sink }));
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
      await syncCommands(
        { applicationId: secret(config, config.discord.applicationIdEnv), token: runtime.botToken },
        config.commands,
      );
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
        void forwardEvent(runtime, t, d);
      },
    },
  );
  runtime.gateway = gateway;
  gateway.start();
}
