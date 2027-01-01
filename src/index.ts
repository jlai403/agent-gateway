import { statSync } from "node:fs";

import { createApp, createMultiAgentApp, createPublicInteractionsApp } from "./app";
import { intentsFrom, loadAgentConfigs, type AgentConfig } from "./config";
import { createLogger } from "./log";
import { createAgentRuntime, startAgent, type AgentRuntime } from "./runtime";

const DEFAULT_PORT = 8090;
const DEFAULT_PUBLIC_PORT = 8091;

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

function loadConfigs(path: string): AgentConfig[] {
  try {
    return loadAgentConfigs(path);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

function startAgents(runtimes: AgentRuntime[]): void {
  for (const runtime of runtimes) {
    void startAgent(runtime).catch((err) => runtime.log.error("agent startup failed", err));
  }
}

async function runMulti(configPath: string): Promise<void> {
  const version = process.env.GATEWAY_VERSION || "dev";
  const runtimes = loadConfigs(configPath).map(createAgentRuntime);
  const internalPort = parsePort(process.env.INTERNAL_PORT ?? process.env.PORT, DEFAULT_PORT, "INTERNAL_PORT");
  const publicPort = parsePort(process.env.PUBLIC_PORT, DEFAULT_PUBLIC_PORT, "PUBLIC_PORT");
  const internalApp = createMultiAgentApp(runtimes, { version });
  const publicApp = createPublicInteractionsApp(runtimes);

  Bun.serve({ port: internalPort, fetch: internalApp.fetch });
  Bun.serve({ port: publicPort, fetch: publicApp.fetch });
  log.info(`gateway up: agents=${runtimes.map((r) => r.id).join(",")} internal=${internalPort} public=${publicPort} version=${version}`);
  startAgents(runtimes);
}

async function runSingle(configPath: string): Promise<void> {
  const version = process.env.GATEWAY_VERSION || "dev";
  const runtime = createAgentRuntime(loadConfigs(configPath)[0]!);
  const port = parsePort(process.env.PORT, DEFAULT_PORT, "PORT");
  const gatewayToken = requireEnv("GATEWAY_TOKEN");
  const app = createApp({
    rest: runtime.rest,
    token: gatewayToken,
    version,
    sttConfigured: runtime.transcribe !== null,
    typingScopes: runtime.typingScopes,
    interactions: runtime.interactions,
  });

  Bun.serve({ port, fetch: app.fetch });
  log.info(
    `gateway up: intents=${intentsFrom(runtime.config)} consumer=${runtime.config.inbound.url} stt=${runtime.transcribe ? "on" : "off"} config=${configPath}`,
  );
  startAgents([runtime]);
}

const configPath = process.env.GATEWAY_CONFIG ?? "./config";
if (isDirectory(configPath)) {
  await runMulti(configPath);
} else {
  await runSingle(configPath);
}
