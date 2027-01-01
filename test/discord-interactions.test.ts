import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

import { createPublicInteractionsApp, type MultiAgentContext } from "../src/app";
import { createDiscordInteractionHandler, type DiscordInteractionHandlerDeps, type DiscordInteractions } from "../src/discord/interactions";
import type { DiscordRest } from "../src/discord/rest";
import { setLogSink } from "../src/log";
import { WorkerClient } from "../src/worker-client";

const TOKEN = "sekrit";
const silentWorker: Pick<WorkerClient, "forwardInteraction"> = { forwardInteraction: async () => null };
const silentRest: Pick<DiscordRest, "followUpInteraction"> = { followUpInteraction: async () => {} };

function restStub(): DiscordRest {
  return { sendMessage: async () => ({ id: "m1" }), editMessage: async () => {}, addReaction: async () => {}, triggerTyping: async () => {}, getMe: async () => ({ id: "x", username: "b" }) } as unknown as DiscordRest;
}

function workerFor(fetchImpl: typeof fetch, timeoutMs = 1000): WorkerClient {
  return new WorkerClient({ baseUrl: "http://consumer:8080", token: "tok", timeoutMs, fetchImpl });
}

function interactionsApp(interactions: DiscordInteractions) {
  const context: MultiAgentContext = {
    id: "alpha",
    token: TOKEN,
    rest: restStub(),
    interactions,
    health: () => ({ socket: "ready", status: "ready", intents: 1, stt: false, worker: "http://worker", botId: "x" }),
  };
  return createPublicInteractionsApp([context]);
}

function makeInteractions(
  hex: string,
  extra: Partial<DiscordInteractionHandlerDeps> & { host?: string; path?: string } = {},
): DiscordInteractions {
  const { host = "x", path = "/interactions", ...handler } = extra;
  return {
    route: { host, path },
    handle: createDiscordInteractionHandler({
      publicKey: hex,
      applicationId: "app1",
      worker: silentWorker,
      rest: silentRest,
      prefix: "deal",
      defer: true,
      deferWindowMs: 50,
      ...handler,
    }),
  };
}

function makeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const hex = spki.subarray(spki.length - 32).toString("hex");
  return { hex, privateKey };
}

function signBody(privateKey: any, body: string): { sig: string; ts: string } {
  const ts = String(Math.floor(Date.now() / 1000));
  const msg = Buffer.from(ts + body);
  const sig = sign(null, msg, privateKey).toString("hex");
  return { sig, ts };
}

describe("interactions", () => {
  test("PING returns PONG", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 1 });
    const { sig, ts } = signBody(privateKey, body);
    const app = interactionsApp(makeInteractions(hex));
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
      body,
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  test("bad signature → 401", async () => {
    const { hex } = makeKeys();
    const body = JSON.stringify({ type: 1 });
    const app = interactionsApp(makeInteractions(hex));
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": "00".repeat(64), "X-Signature-Timestamp": String(Math.floor(Date.now() / 1000)) },
      body,
    }));
    expect(res.status).toBe(401);
  });

  test("missing signature → 401", async () => {
    const { hex } = makeKeys();
    const app = interactionsApp(makeInteractions(hex));
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: 1 }),
    }));
    expect(res.status).toBe(401);
  });

  test("stale timestamp → 401", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 1 });
    const oldTs = String(Math.floor(Date.now() / 1000) - 600);
    const msg = Buffer.from(oldTs + body);
    const sig = sign(null, msg, privateKey).toString("hex");
    const app = interactionsApp(makeInteractions(hex));
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": oldTs },
      body,
    }));
    expect(res.status).toBe(401);
  });

  test("modal returned within window is returned verbatim", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 3, data: { custom_id: "deal:prefs:kw" }, token: "tok123" });
    const { sig, ts } = signBody(privateKey, body);
    const fetchImpl = (async () => new Response(JSON.stringify({ type: 9, data: { custom_id: "deal:prefs:kw", title: "Kw", components: [] } }), { status: 200 })) as unknown as typeof fetch;
    const deps = makeInteractions(hex, { deferWindowMs: 200, worker: workerFor(fetchImpl) });
    const app = interactionsApp(deps);
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
      body,
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.type).toBe(9);
  });

  test("slow consumer falls back to defer", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 3, data: { custom_id: "deal:prefs:kw" }, token: "tok123" });
    const { sig, ts } = signBody(privateKey, body);
    const fetchImpl = (async () => { await Bun.sleep(200); return new Response(JSON.stringify({ type: 9, data: { custom_id: "deal:prefs:kw", title: "Kw", components: [] } }), { status: 200 }); }) as unknown as typeof fetch;
    const deps = makeInteractions(hex, { deferWindowMs: 50, worker: workerFor(fetchImpl) });
    const app = interactionsApp(deps);
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
      body,
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.type).toBe(6);
  });

  test("consumer failure is logged", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 2, data: { custom_id: "deal:prefs" }, token: "tok123" });
    const { sig, ts } = signBody(privateKey, body);
    const lines: string[] = [];
    setLogSink((line) => lines.push(line));
    try {
      const fetchImpl = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
      const deps = makeInteractions(hex, { worker: workerFor(fetchImpl) });
      const app = interactionsApp(deps);
      await app.fetch(new Request("http://x/interactions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
        body,
      }));
      await Bun.sleep(20);
      expect(lines.some((l) => l.includes("consumer returned 500"))).toBe(true);
    } finally {
      setLogSink(null);
    }
  });

  test("deferred result is patched through DiscordRest", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 2, data: { custom_id: "deal:prefs" }, token: "interaction-token" });
    const { sig, ts } = signBody(privateKey, body);
    const followUps: unknown[] = [];
    const worker = {
      forwardInteraction: async () => ({ type: 4, data: { content: "done" } }),
    };
    const rest = {
      followUpInteraction: async (appId: string, token: string, payload: unknown) => {
        followUps.push({ appId, token, payload });
      },
    };
    const deps = makeInteractions(hex, { worker, rest });
    const app = interactionsApp(deps);
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
      body,
    }));

    expect((await res.json()).type).toBe(5);
    await Bun.sleep(10);
    expect(followUps).toEqual([
      { appId: "app1", token: "interaction-token", payload: { type: 4, data: { content: "done" } } },
    ]);
  });

  test("unknown prefix → 400", async () => {
    const { hex, privateKey } = makeKeys();
    const body = JSON.stringify({ type: 2, data: { custom_id: "nanny:prefs" }, token: "tok123" });
    const { sig, ts } = signBody(privateKey, body);
    const app = interactionsApp(makeInteractions(hex));
    const res = await app.fetch(new Request("http://x/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts },
      body,
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.type).toBe(4);
  });
});
