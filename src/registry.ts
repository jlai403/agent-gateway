import type { MultiAgentContext } from "./app";
import { assertNoConflicts, parseAgentConfig, type AgentConfig } from "./config";
import { ConflictError, ValidationError } from "./errors";
import { createLogger, type Logger } from "./log";
import { createAgentRuntime, startAgent, type AgentRuntime } from "./runtime";
import type { AgentRecord, AgentStore } from "./store";

export type AgentDocument = {
  id: string;
  config: AgentConfig;
  createdAt: string;
  updatedAt: string;
};

export interface AgentAdmin {
  listAgents(): AgentRecord[];
  getAgent(id: string): AgentRecord | undefined;
  putAgent(id: string, raw: unknown): Promise<{ record: AgentRecord; created: boolean }>;
  deleteAgent(id: string): Promise<boolean>;
  importAgents(raw: unknown): Promise<AgentRecord[]>;
}

export type AgentContextSource = {
  list(): MultiAgentContext[];
  get(id: string): MultiAgentContext | undefined;
};

export type AgentRegistryDeps = {
  store: AgentStore;
  createRuntime?: (config: AgentConfig) => AgentRuntime;
  startRuntime?: (runtime: AgentRuntime) => Promise<void>;
  logger?: Logger;
  now?: () => Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function importDocuments(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && Array.isArray(raw.agents)) return raw.agents;
  throw new ValidationError('import body must be { "agents": [...] } or a JSON array');
}

export class AgentRegistry implements AgentContextSource, AgentAdmin {
  private readonly store: AgentStore;
  private readonly createRuntime: (config: AgentConfig) => AgentRuntime;
  private readonly startRuntime: (runtime: AgentRuntime) => Promise<void>;
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly runtimes = new Map<string, AgentRuntime>();
  private locked = false;
  private readonly waiters: (() => void)[] = [];

  constructor(deps: AgentRegistryDeps) {
    this.store = deps.store;
    this.createRuntime = deps.createRuntime ?? createAgentRuntime;
    this.startRuntime = deps.startRuntime ?? ((runtime) => startAgent(runtime));
    this.log = deps.logger ?? createLogger("gateway:registry");
    this.now = deps.now ?? (() => new Date());
  }

  list(): MultiAgentContext[] {
    return [...this.runtimes.values()];
  }

  get(id: string): MultiAgentContext | undefined {
    return this.runtimes.get(id);
  }

  listAgents(): AgentRecord[] {
    return this.store.list();
  }

  getAgent(id: string): AgentRecord | undefined {
    return this.store.get(id);
  }

  startAll(): void {
    const records = this.store.list();
    const configs = records.map((record) =>
      parseAgentConfig(record.config, { expectedId: record.id, source: `stored agent "${record.id}"` }),
    );
    assertNoConflicts(configs, []);
    const next = records.map((record) => ({
      config: configs.find((config) => config.id === record.id)!,
      runtime: this.createRuntime(configs.find((config) => config.id === record.id)!),
    }));
    for (const entry of next) this.runtimes.set(entry.config.id, entry.runtime);
    for (const entry of next) this.launch(entry.runtime);
  }

  putAgent(id: string, raw: unknown): Promise<{ record: AgentRecord; created: boolean }> {
    return this.exclusive(async () => {
      const config = parseAgentConfig(raw, { expectedId: id });
      const existing = this.store.get(id);
      const existingConfigs = this.store.list().map((record) => record.config);
      assertNoConflicts([config], existingConfigs);
      const record = this.store.upsert(config, this.now());
      await this.swap(config);
      return { record, created: existing === undefined };
    });
  }

  deleteAgent(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const existing = this.store.get(id);
      const runtime = this.runtimes.get(id);
      if (!existing && !runtime) return false;
      if (runtime) {
        runtime.disable();
        await runtime.stop();
        this.runtimes.delete(id);
      }
      const deleted = this.store.delete(id);
      return deleted || runtime !== undefined;
    });
  }

  importAgents(raw: unknown): Promise<AgentRecord[]> {
    return this.exclusive(async () => {
      const documents = importDocuments(raw);
      const configs = documents.map((document) => parseAgentConfig(document));
      const existingConfigs = this.store.list().map((record) => record.config);
      assertNoConflicts(configs, existingConfigs);
      const records = this.store.upsertMany(configs, this.now());

      const previous = configs
        .map((config) => this.runtimes.get(config.id))
        .filter((runtime): runtime is AgentRuntime => runtime !== undefined);
      const next = configs.map((config) => ({ config, runtime: this.createRuntime(config) }));
      for (const entry of next) this.runtimes.set(entry.config.id, entry.runtime);
      for (const runtime of previous) runtime.disable();
      await Promise.all(previous.map((runtime) => runtime.stop()));
      for (const entry of next) {
        if (this.runtimes.get(entry.config.id) === entry.runtime) this.launch(entry.runtime);
      }
      return records;
    });
  }

  async stopAll(): Promise<void> {
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    for (const runtime of runtimes) runtime.disable();
    await Promise.all(runtimes.map((runtime) => runtime.stop()));
  }

  private async swap(config: AgentConfig): Promise<void> {
    const old = this.runtimes.get(config.id);
    const next = this.createRuntime(config);
    this.runtimes.set(config.id, next);
    if (old) {
      old.disable();
      await old.stop();
    }
    if (this.runtimes.get(config.id) === next) this.launch(next);
  }

  private launch(runtime: AgentRuntime): void {
    void this.startRuntime(runtime).catch((err) => {
      if (!runtime.accepting || (err instanceof Error && err.name === "AbortError")) return;
      runtime.log.error("agent startup failed", err);
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.locked) {
      this.locked = true;
      return fn().finally(() => this.release());
    }
    return new Promise<T>((resolve, reject) => {
      this.waiters.push(() => {
        fn().then(resolve, reject).finally(() => this.release());
      });
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.locked = false;
  }
}
