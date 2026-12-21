import { statSync } from "node:fs";

import {
  createApp,
  createMultiAgentApp,
  createPublicInteractionsApp,
  handleMessage,
  type AgentHealth,
} from "./app";
import { loadAgentConfigs, loadConfig, intentsFrom, secret, type AgentConfig, type GatewayConfig } from "./config";
import { syncCommands } from "./commands";
import { DiscordGateway, type ReadyUser } from "./discord/gateway";
import type { MessageFilter } from "./discord/messages";
import { DiscordRest } from "./discord/rest";
import { TypingScopes } from "./discord/typing-scopes";
import type { InteractionDeps } from "./interactions";
import { createLogger, setLogSink, type Logger } from "./log";
import { createLogShipper } from "./logShip";
import { createTranscriber, type Transcriber } from "./stt";
import { WorkerClient } from "./worker-client";

const DEFAULT_PORT = 8090;
const DEFAULT_PUBLIC_PORT = 8091;
const BACKOFF_CAP_MS = 30_000;
const DEFAULT_GATEWAY_WS_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

const log = createLogger("gateway");

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    log.error(`${name} is not set`);
    process.exit(1);
  }
  return value;
}

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    log.error(`${name} must be an integer between 1 and 65535, got "${raw}"`);
    process.exit(1);
  }
  return port;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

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

type AgentRuntime = {
  config: AgentConfig;
  id: string;
  botToken: string;
  token: string;
  log: Logger;
  rest: DiscordRest;
  worker: WorkerClient;
  transcribe: Transcriber | null;
  filter: MessageFilter;
  typingScopes: TypingScopes;
  interactions?: InteractionDeps;
  gateway: DiscordGateway | null;
  botUser: ReadyUser | null;
  health: () => AgentHealth;
};

function createAgentRuntime(config: AgentConfig): AgentRuntime {
  const id = config.id;
  const logger = createLogger(`agent:${id}`);
  const botToken = secret(config, config.discord.tokenEnv);
  const token = secret(config, config.inbound.authEnv);
  const rest = new DiscordRest({ token: botToken, apiBase: process.env.DISCORD_API_BASE || undefined });
  const worker = new WorkerClient({ url: config.inbound.url, token, timeoutMs: config.inbound.timeoutMs });
  const transcribe = buildTranscriber(config, createLogger(`agent:${id}:stt`));
  const filter = buildFilter(config);
  const typingScopes = new TypingScopes(rest, config.typing.intervalMs, logger);
  const interactions = buildInteractions(config, token, createLogger(`agent:${id}:interactions`));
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

async function startAgent(runtime: AgentRuntime): Promise<void> {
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

async function runMulti(configPath: string): Promise<void> {
  let configs: AgentConfig[];
  try {
    configs = loadAgentConfigs(configPath);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const version = process.env.GATEWAY_VERSION || "dev";
  const runtimes = configs.map(createAgentRuntime);
  const internalPort = parsePort(process.env.INTERNAL_PORT ?? process.env.PORT, DEFAULT_PORT, "INTERNAL_PORT");
  const publicPort = parsePort(process.env.PUBLIC_PORT, DEFAULT_PUBLIC_PORT, "PUBLIC_PORT");
  const internalApp = createMultiAgentApp(runtimes, { version });
  const publicApp = createPublicInteractionsApp(runtimes);

  Bun.serve({ port: internalPort, fetch: internalApp.fetch });
  Bun.serve({ port: publicPort, fetch: publicApp.fetch });
  log.info(`gateway up: agents=${runtimes.map((r) => r.id).join(",")} internal=${internalPort} public=${publicPort} version=${version}`);

  for (const runtime of runtimes) {
    void startAgent(runtime).catch((err) => runtime.log.error("agent startup failed", err));
  }
}

async function runSingle(configPath: string): Promise<void> {
  let config: GatewayConfig;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const port = parsePort(process.env.PORT, DEFAULT_PORT, "PORT");
  const gatewayToken = requireEnv("GATEWAY_TOKEN");
  const botToken = secret(config, config.discord.tokenEnv);
  const intents = intentsFrom(config);

  if (config.logging.shipUrl) {
    const shipper = createLogShipper({
      url: config.logging.shipUrl,
      token: gatewayToken,
      onError: (message) => console.error(JSON.stringify({ t: new Date().toISOString(), level: "warn", scope: "logShip", msg: message })),
    });
    setLogSink((line) => shipper.push(line));
  }

  const rest = new DiscordRest({ token: botToken, apiBase: process.env.DISCORD_API_BASE || undefined });
  const consumerToken = secret(config, config.inbound.authEnv);
  const worker = new WorkerClient({ url: config.inbound.url, token: consumerToken, timeoutMs: config.inbound.timeoutMs });
  const transcribe = buildTranscriber(config, createLogger("stt"));
  const filter = buildFilter(config);
  const typingScopes = new TypingScopes(rest, config.typing.intervalMs);
  const interactions = buildInteractions(config, consumerToken, createLogger("interactions"));

  const app = createApp({
    rest,
    token: gatewayToken,
    version: process.env.GATEWAY_VERSION || "dev",
    sttConfigured: transcribe !== null,
    typingScopes,
    interactions,
  });

  Bun.serve({ port, fetch: app.fetch });

  const botUser = await waitForBotUser(rest, log);
  log.info(`gateway up: intents=${intents} consumer=${config.inbound.url} bot=${botUser.id} stt=${transcribe ? "on" : "off"} config=${configPath}`);

  if (config.interactions.enabled && config.discord.applicationIdEnv) {
    try {
      await syncCommands(
        { applicationId: secret(config, config.discord.applicationIdEnv), token: botToken },
        config.commands,
      );
      log.info(`commands synced: ${config.commands.length}`);
    } catch (err) {
      log.warn("command sync failed", err);
    }
  }

  const gateway = new DiscordGateway(
    {
      token: botToken,
      intents,
      url: process.env.DISCORD_GATEWAY_URL || DEFAULT_GATEWAY_WS_URL,
      presence: config.presence,
      log,
    },
    {
      onMessage: (d, t) => {
        if (!t || !config.events.forward.includes(t)) return;
        if (config.inbound.payload === "chat") {
          if (t !== "MESSAGE_CREATE") return;
          void handleMessage(
            {
              rest,
              worker,
              log,
              botUserId: botUser.id,
              transcribe,
              filter,
              typingEnabled: config.typing.enabled,
              voicePrefix: config.message.audio.prefix,
            },
            d,
            t,
          );
          return;
        }
        const channelId = (d as { channel_id?: string } | null)?.channel_id;
        const guildId = (d as { guild_id?: string } | null)?.guild_id;
        const body = { type: t, channelId, guildId, event: d };
        const retry = config.inbound.retry;
        void (async () => {
          for (let i = 0; i < retry.attempts; i += 1) {
            try {
              const res = await fetch(config.inbound.url, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${consumerToken}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(config.inbound.timeoutMs),
              });
              if (res.ok) return;
              if (res.status === 404 || res.status === 502) {
                log.warn(`consumer not ready (${res.status}) for ${t}`);
                return;
              }
              log.warn(`consumer returned ${res.status} for ${t}`);
              return;
            } catch (err) {
              log.warn(`forward ${t} failed (attempt ${i + 1}/${retry.attempts})`, err);
              if (i < retry.attempts - 1) await Bun.sleep(retry.backoffMs);
            }
          }
        })();
      },
    },
  );
  gateway.start();
}

const configPath = process.env.GATEWAY_CONFIG ?? "./config";
if (isDirectory(configPath)) {
  await runMulti(configPath);
} else {
  await runSingle(configPath);
}
