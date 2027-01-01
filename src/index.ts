import { createMultiAgentApp, createPublicInteractionsApp } from "./app";
import { createLogger } from "./log";
import { AgentRegistry } from "./registry";
import { openAgentStore } from "./store";

const DEFAULT_PORT = 8090;
const DEFAULT_PUBLIC_PORT = 8091;

const log = createLogger("gateway");

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    log.error(`${name} must be an integer between 1 and 65535, got "${raw}"`);
    process.exit(1);
  }
  return port;
}

function openStoreOrExit() {
  try {
    return openAgentStore();
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const opened = openStoreOrExit();
const registry = new AgentRegistry({ store: opened.store, logger: log });
try {
  registry.startAll();
} catch (err) {
  log.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const version = process.env.GATEWAY_VERSION || "dev";
const internalPort = parsePort(process.env.INTERNAL_PORT ?? process.env.PORT, DEFAULT_PORT, "INTERNAL_PORT");
const publicPort = parsePort(process.env.PUBLIC_PORT, DEFAULT_PUBLIC_PORT, "PUBLIC_PORT");
const internalApp = createMultiAgentApp(registry, { version, admin: registry });
const publicApp = createPublicInteractionsApp(registry);

Bun.serve({ port: internalPort, fetch: internalApp.fetch });
Bun.serve({ port: publicPort, fetch: publicApp.fetch });
log.warn("WARNING: /admin/* is unauthenticated on the internal listener; auth is deferred to Pocket ID");
log.info(
  `gateway up: db=${opened.path} agents=${registry
    .list()
    .map((ctx) => ctx.id)
    .join(",")} internal=${internalPort} public=${publicPort} version=${version}`,
);
