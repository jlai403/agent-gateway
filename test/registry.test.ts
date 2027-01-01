import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAgentConfig } from "../src/config";
import { createLogger } from "../src/log";
import { AgentRegistry } from "../src/registry";
import { startAgent, type AgentRuntime } from "../src/runtime";
import { openAgentStore } from "../src/store";
import { deferred, envFor, makeFakeRuntime, rawConfig, restoreTestEnv, setTestEnv, type FakeRuntimeOptions } from "./support";

const dirs: string[] = [];
const closers: (() => void)[] = [];

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "agent-gateway-registry-"));
  dirs.push(dir);
  const opened = openAgentStore({ path: join(dir, "gateway.db") });
  closers.push(() => opened.close());
  return opened.store;
}

function newRegistry(store: ReturnType<typeof tempStore>, opts: {
  runtimeOptions?: FakeRuntimeOptions[];
  started?: string[];
  startedAt?: string[];
  startRuntime?: (runtime: AgentRuntime) => Promise<void>;
} = {}) {
  const created: AgentRuntime[] = [];
  const started = opts.started ?? [];
  const registry = new AgentRegistry({
    store,
    logger: createLogger("test:registry", { level: "error", write: () => {} }),
    createRuntime: (config) => {
      const runtime = makeFakeRuntime(config, opts.runtimeOptions?.shift() ?? {});
      created.push(runtime);
      return runtime;
    },
    startRuntime:
      opts.startRuntime ??
      (async (runtime) => {
        started.push(runtime.id);
        opts.startedAt?.push(runtime.config.inbound.url);
      }),
  });
  return { registry, created, started, startedAt: opts.startedAt ?? [] };
}

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  restoreTestEnv();
});

describe("AgentRegistry lifecycle", () => {
  test("adds an agent, persists it, installs the runtime immediately, and starts asynchronously", async () => {
    setTestEnv(envFor("alpha"));
    const store = tempStore();
    const { registry, created, started } = newRegistry(store);

    const result = await registry.putAgent("alpha", rawConfig("alpha"));

    expect(result.created).toBe(true);
    expect(store.get("alpha")?.config.id).toBe("alpha");
    expect(registry.get("alpha")).toBe(created[0]);
    expect(registry.list().map((ctx) => ctx.id)).toEqual(["alpha"]);
    await Bun.sleep(0);
    expect(started).toEqual(["alpha"]);
  });

  test("swaps an existing agent: old runtime stops and closes first, new starts after; old turns drain", async () => {
    setTestEnv(envFor("alpha"));
    const store = tempStore();
    const stopGate = deferred<void>();
    const oldTurn = deferred<string>();
    const { registry, created, started, startedAt } = newRegistry(store, {
      runtimeOptions: [{ stop: () => stopGate.promise }],
      startedAt: [],
    });

    await registry.putAgent("alpha", rawConfig("alpha"));
    const oldRuntime = created[0]!;
    await Bun.sleep(0);
    expect(started).toEqual(["alpha"]);

    const tracked = oldRuntime.track(oldTurn.promise);
    const update = registry.putAgent("alpha", rawConfig("alpha", { inbound: { url: "http://changed:8080" } }));
    await Bun.sleep(0);

    const nextRuntime = created[1]!;
    expect(registry.get("alpha")).toBe(nextRuntime);
    expect(oldRuntime.accepting).toBe(false);
    expect(started).toEqual(["alpha"]);
    expect(store.get("alpha")?.config.inbound.url).toBe("http://changed:8080");

    let drained = false;
    const drain = oldRuntime.drain().then(() => {
      drained = true;
    });
    oldTurn.resolve("done");
    await drain;

    stopGate.resolve();
    const result = await update;
    expect(result.created).toBe(false);
    await Bun.sleep(0);
    expect(started).toEqual(["alpha", "alpha"]);
    expect(startedAt).toEqual(["http://worker-alpha:8080", "http://changed:8080"]);
    expect(drained).toBe(true);
    await tracked;
  });

  test("removes an agent: disables and stops its runtime, then deletes the row", async () => {
    setTestEnv(envFor("alpha"));
    const store = tempStore();
    const events: string[] = [];
    const { registry, created } = newRegistry(store, { runtimeOptions: [{ events }] });

    await registry.putAgent("alpha", rawConfig("alpha"));
    const runtime = created[0]!;
    await Bun.sleep(0);

    const deleted = await registry.deleteAgent("alpha");

    expect(deleted).toBe(true);
    expect(runtime.accepting).toBe(false);
    expect(registry.get("alpha")).toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(store.get("alpha")).toBeUndefined();
    expect(events).toContain("stop:alpha");
    expect(events).toContain("stopTyping:alpha");
    expect(await registry.deleteAgent("alpha")).toBe(false);
  });

  test("startAll restores persisted agents on restart", async () => {
    setTestEnv(envFor("alpha", "beta"));
    const store = tempStore();
    const first = newRegistry(store);
    await first.registry.putAgent("alpha", rawConfig("alpha"));
    await first.registry.putAgent("beta", rawConfig("beta"));
    await Bun.sleep(0);

    const restartedStarted: string[] = [];
    const second = newRegistry(store, { started: restartedStarted });
    second.registry.startAll();

    expect(second.registry.list().map((ctx) => ctx.id).sort()).toEqual(["alpha", "beta"]);
    await Bun.sleep(0);
    expect(restartedStarted.sort()).toEqual(["alpha", "beta"]);
  });

  test("cancels startAgent mid-start so an aborted runtime never opens a gateway", async () => {
    setTestEnv(envFor("alpha"));
    const config = parseAgentConfig(rawConfig("alpha"));
    const getMe = deferred<{ id: string; username: string }>();
    const runtime = makeFakeRuntime(config, { getMe: () => getMe.promise });

    const starting = startAgent(runtime);
    runtime.disable();
    getMe.resolve({ id: "alpha-bot", username: "mock-bot" });

    await expect(starting).rejects.toThrow("cancelled");
    expect(runtime.gateway).toBeNull();
  });

  test("a runtime startup failure after acceptance keeps the persisted agent", async () => {
    setTestEnv(envFor("alpha"));
    const store = tempStore();
    const { registry } = newRegistry(store, {
      startRuntime: async () => {
        throw new Error("discord 401");
      },
    });

    const result = await registry.putAgent("alpha", rawConfig("alpha"));
    await Bun.sleep(0);

    expect(result.created).toBe(true);
    expect(store.get("alpha")).toBeDefined();
    expect(registry.get("alpha")).toBeDefined();
  });
});
