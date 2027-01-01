import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMultiAgentApp } from "../src/app";
import { createLogger } from "../src/log";
import { AgentRegistry } from "../src/registry";
import { openAgentStore } from "../src/store";
import { envFor, makeFakeRuntime, rawConfig, restoreTestEnv, setTestEnv } from "./support";

const dirs: string[] = [];
const closers: (() => void)[] = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agent-gateway-admin-"));
  dirs.push(dir);
  const opened = openAgentStore({ path: join(dir, "gateway.db") });
  closers.push(() => opened.close());
  const created: ReturnType<typeof makeFakeRuntime>[] = [];
  const registry = new AgentRegistry({
    store: opened.store,
    logger: createLogger("test:admin", { level: "error", write: () => {} }),
    createRuntime: (config) => {
      const runtime = makeFakeRuntime(config);
      created.push(runtime);
      return runtime;
    },
    startRuntime: async () => {},
  });
  const app = createMultiAgentApp(registry, { version: "vtest", admin: registry });
  return { app, registry, store: opened.store, created };
}

function put(app: ReturnType<typeof setup>["app"], id: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(`/admin/agents/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function postJson(app: ReturnType<typeof setup>["app"], path: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  restoreTestEnv();
});

describe("admin API CRUD", () => {
  test("PUT creates, GET lists/reads, PUT updates, DELETE removes and routes follow immediately", async () => {
    setTestEnv(envFor("alpha"));
    const { app, registry, store, created } = setup();

    const createdRes = await put(app, "alpha", rawConfig("alpha"));
    expect(createdRes.status).toBe(201);
    const doc = (await createdRes.json()) as any;
    expect(doc.id).toBe("alpha");
    expect(doc.config.id).toBe("alpha");
    expect(typeof doc.createdAt).toBe("string");
    expect(store.get("alpha")).toBeDefined();

    const list = await app.request("/admin/agents");
    expect(list.status).toBe(200);
    expect(((await list.json()) as any).agents.map((agent: any) => agent.id)).toEqual(["alpha"]);

    const one = await app.request("/admin/agents/alpha");
    expect(one.status).toBe(200);
    expect(((await one.json()) as any).config.inbound.url).toBe("http://worker-alpha:8080");
    expect((await app.request("/admin/agents/missing")).status).toBe(404);

    const oldRuntime = created[0]!;
    const updatedRes = await put(app, "alpha", rawConfig("alpha", { inbound: { url: "http://changed:8080" } }));
    expect(updatedRes.status).toBe(200);
    expect(((await updatedRes.json()) as any).config.inbound.url).toBe("http://changed:8080");
    expect(oldRuntime.accepting).toBe(false);
    expect(registry.get("alpha")).toBe(created[1]);

    const deleteRes = await app.request("/admin/agents/alpha", { method: "DELETE" });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true, id: "alpha" });
    expect((await app.request("/admin/agents/alpha")).status).toBe(404);
    expect((await app.request("/agents/alpha/health")).status).toBe(404);
    expect(store.get("alpha")).toBeUndefined();
    expect((await app.request("/admin/agents/alpha", { method: "DELETE" })).status).toBe(404);
  });

  test("PATCH is not implemented and the OpenAPI contract has no PATCH", async () => {
    setTestEnv(envFor("alpha"));
    const { app } = setup();
    const res = await app.request("/admin/agents/alpha", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);

    const spec = (await (await app.request("/admin/openapi.json")).json()) as any;
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/admin/agents/{id}"].patch).toBeUndefined();
    expect(spec.paths["/admin/agents/{id}"].put).toBeDefined();
    expect(spec.paths["/admin/import"].post).toBeDefined();
  });
});

describe("admin API validation and conflicts", () => {
  test("rejects schema-invalid config, missing env vars, and id mismatches with no state change", async () => {
    setTestEnv(envFor("alpha"));
    const { app, registry, store, created } = setup();

    const badSchema = await put(app, "alpha", rawConfig("alpha", { discord: { intents: [] } }));
    expect(badSchema.status).toBe(400);
    expect(store.get("alpha")).toBeUndefined();
    expect(registry.get("alpha")).toBeUndefined();
    expect(created).toHaveLength(0);

    const missingEnv = await put(app, "beta", rawConfig("beta"));
    expect(missingEnv.status).toBe(400);
    expect(store.get("beta")).toBeUndefined();

    const mismatch = await put(app, "alpha", rawConfig("beta"));
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as any).error).toContain("immutable");
    expect(store.get("alpha")).toBeUndefined();

    const malformed = await app.request("/admin/agents/alpha", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
  });

  test("rejects duplicate bot tokens and interactions host/path collisions without touching the old runtime", async () => {
    const envValues = { ...envFor("alpha", "beta") };
    envValues.BETA_DISCORD_BOT_TOKEN = envValues.ALPHA_DISCORD_BOT_TOKEN;
    setTestEnv(envValues);
    const { app, registry, created } = setup();

    expect((await put(app, "alpha", rawConfig("alpha"))).status).toBe(201);
    const originalRuntime = created[0]!;

    const duplicateToken = await put(app, "beta", rawConfig("beta"));
    expect(duplicateToken.status).toBe(409);
    expect(((await duplicateToken.json()) as any).error).toContain("bot token");
    expect(registry.get("beta")).toBeUndefined();
    expect(registry.get("alpha")).toBe(originalRuntime);
    expect(created).toHaveLength(1);

    restoreTestEnv();
    setTestEnv({
      ...envFor("gamma", "delta"),
      GAMMA_APPLICATION_ID: "a",
      GAMMA_PUBLIC_KEY: "00",
      DELTA_APPLICATION_ID: "b",
      DELTA_PUBLIC_KEY: "11",
    });
    const interactions = {
      enabled: true,
      host: "Agent-Gateway.Example",
      path: "/shared/interactions",
      prefix: "x",
    };
    const gamma = rawConfig("gamma", {
      discord: { applicationIdEnv: "GAMMA_APPLICATION_ID", publicKeyEnv: "GAMMA_PUBLIC_KEY" },
      interactions: { ...interactions, prefix: "gamma" },
    });
    const delta = rawConfig("delta", {
      discord: { applicationIdEnv: "DELTA_APPLICATION_ID", publicKeyEnv: "DELTA_PUBLIC_KEY" },
      interactions: { ...interactions, host: "agent-gateway.example", prefix: "delta" },
    });
    expect((await put(app, "gamma", gamma)).status).toBe(201);
    const collision = await put(app, "delta", delta);
    expect(collision.status).toBe(409);
    expect(((await collision.json()) as any).error).toContain("collide");
    expect(registry.get("delta")).toBeUndefined();

    const differentPath = rawConfig("delta", {
      discord: { applicationIdEnv: "DELTA_APPLICATION_ID", publicKeyEnv: "DELTA_PUBLIC_KEY" },
      interactions: { ...interactions, host: "agent-gateway.example", path: "/other", prefix: "delta" },
    });
    expect((await put(app, "delta", differentPath)).status).toBe(201);
  });

  test("rejects interactions enabled without a host", async () => {
    setTestEnv({
      ...envFor("alpha"),
      ALPHA_APPLICATION_ID: "a",
      ALPHA_PUBLIC_KEY: "00",
    });
    const { app, store } = setup();
    const config = rawConfig("alpha", {
      discord: { applicationIdEnv: "ALPHA_APPLICATION_ID", publicKeyEnv: "ALPHA_PUBLIC_KEY" },
      interactions: { enabled: true, prefix: "alpha" },
    });
    const res = await put(app, "alpha", config);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain("interactions.host");
    expect(store.get("alpha")).toBeUndefined();
  });
});

describe("admin import atomicity", () => {
  test("one bad document changes nothing; a valid batch persists and applies all", async () => {
    setTestEnv(envFor("alpha", "beta", "gamma"));
    const { app, registry, store, created } = setup();
    expect((await put(app, "alpha", rawConfig("alpha"))).status).toBe(201);
    const alphaRuntime = created[0]!;

    const badBatch = await postJson(app, "/admin/import", {
      agents: [rawConfig("beta"), rawConfig("gamma", { discord: { intents: [] } })],
    });
    expect(badBatch.status).toBe(400);
    expect(store.get("beta")).toBeUndefined();
    expect(store.list().map((record) => record.id)).toEqual(["alpha"]);
    expect(registry.get("alpha")).toBe(alphaRuntime);

    const goodBatch = await postJson(app, "/admin/import", {
      agents: [rawConfig("beta"), rawConfig("gamma")],
    });
    expect(goodBatch.status).toBe(200);
    const body = (await goodBatch.json()) as any;
    expect(body.imported).toEqual(["beta", "gamma"]);
    expect(store.list().map((record) => record.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(registry.get("alpha")).toBe(alphaRuntime);
    expect(registry.get("beta")).toBeDefined();
    expect(registry.get("gamma")).toBeDefined();
  });

  test("rejects duplicate ids and duplicate tokens inside a batch without writing", async () => {
    setTestEnv(envFor("beta", "gamma"));
    const { app, store } = setup();

    const duplicateId = await postJson(app, "/admin/import", {
      agents: [rawConfig("beta"), rawConfig("beta")],
    });
    expect(duplicateId.status).toBe(409);
    expect(store.list()).toEqual([]);

    const duplicateToken = await postJson(app, "/admin/import", {
      agents: [rawConfig("beta"), rawConfig("gamma", { discord: { tokenEnv: "BETA_DISCORD_BOT_TOKEN" } })],
    });
    expect(duplicateToken.status).toBe(409);
    expect(store.list()).toEqual([]);
  });

  test("rejects malformed import body", async () => {
    const { app } = setup();
    expect((await postJson(app, "/admin/import", { nope: [] })).status).toBe(400);
    expect((await postJson(app, "/admin/import", { agents: "not-an-array" })).status).toBe(400);
  });
});
