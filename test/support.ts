import type { AgentConfig } from "../src/config";
import { createLogger } from "../src/log";
import type { AgentRuntime } from "../src/runtime";

const envBackup = new Map<string, string | undefined>();

export function setTestEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    if (!envBackup.has(key)) envBackup.set(key, process.env[key]);
    process.env[key] = value;
  }
}

export function restoreTestEnv(): void {
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envBackup.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function merge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (isRecord(value) && isRecord(base[key])) result[key] = merge(base[key], value);
    else result[key] = value;
  }
  return result;
}

export function rawConfig(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const envPrefix = id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const base: Record<string, unknown> = {
    id,
    discord: {
      tokenEnv: `${envPrefix}_DISCORD_BOT_TOKEN`,
      intents: ["GUILDS", "GUILD_MESSAGES", "MESSAGE_CONTENT"],
    },
    events: { forward: ["MESSAGE_CREATE"], channels: [] },
    message: { requireMention: false, ignoreBots: true, audio: { mode: "off", prefix: "[voice note] " } },
    inbound: {
      url: `http://worker-${id}:8080`,
      authEnv: `${envPrefix}_GATEWAY_TOKEN`,
      payload: "chat",
      timeoutMs: 5000,
      retry: { attempts: 1, backoffMs: 0 },
    },
    interactions: { enabled: false, path: "/interactions", prefix: id, defer: true, deferWindowMs: 100 },
    commands: [],
    typing: { enabled: false, intervalMs: 8000 },
    logging: { level: "error", ship: false },
  };
  return merge(base, overrides);
}

export function envFor(...ids: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const id of ids) {
    const prefix = id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    values[`${prefix}_DISCORD_BOT_TOKEN`] = `${id}-bot-token`;
    values[`${prefix}_GATEWAY_TOKEN`] = `${id}-gateway-token`;
  }
  return values;
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export type FakeRuntimeOptions = {
  events?: string[];
  stop?: () => Promise<void>;
  getMe?: () => Promise<{ id: string; username: string }>;
};

export function makeFakeRuntime(config: AgentConfig, opts: FakeRuntimeOptions = {}): AgentRuntime {
  const events = opts.events ?? [];
  const inFlight = new Set<Promise<unknown>>();
  let stopping: Promise<void> | null = null;
  const startController = new AbortController();
  let runtime!: AgentRuntime;

  runtime = {
    config,
    id: config.id,
    botToken: `${config.id}-bot-token`,
    token: `${config.id}-gateway-token`,
    log: createLogger(`agent:${config.id}`, { level: "error", write: () => {} }),
    rest: {
      getMe: opts.getMe ?? (async () => ({ id: `${config.id}-bot`, username: "mock-bot" })),
      sendMessage: async () => ({ id: "m1" }),
      triggerTyping: async () => {},
    } as unknown as AgentRuntime["rest"],
    worker: {} as AgentRuntime["worker"],
    transcribe: null,
    filter: { ignoreBots: true, requireMention: false, audioExempt: false },
    typingScopes: {
      stopAll: () => events.push(`stopTyping:${config.id}`),
    } as unknown as AgentRuntime["typingScopes"],
    interactions: undefined,
    gateway: null,
    botUser: null,
    accepting: true,
    startController,
    preSocketStatus: "connecting",
    health: () => {
      const status = !runtime.accepting ? "stopped" : runtime.gateway?.socketState ?? runtime.preSocketStatus;
      return { socket: status, status, intents: 1, stt: false, worker: config.inbound.url, botId: runtime.botUser?.id ?? null };
    },
    track<T>(promise: Promise<T>): Promise<T> {
      const tracked = promise
        .catch(() => undefined as T)
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
      return tracked;
    },
    disable(): void {
      if (!runtime.accepting) return;
      runtime.accepting = false;
      events.push(`disable:${config.id}`);
      startController.abort();
    },
    stop(): Promise<void> {
      runtime.disable();
      if (!stopping) {
        stopping = (async () => {
          events.push(`stop:${config.id}`);
          await opts.stop?.();
          runtime.typingScopes?.stopAll();
        })();
      }
      return stopping;
    },
    drain(): Promise<void> {
      return (async () => {
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      })();
    },
  };
  return runtime;
}
