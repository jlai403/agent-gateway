import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMultiAgentApp, createPublicInteractionsApp, handleMessage, type MultiAgentContext } from "../src/app";
import { loadAgentConfigs } from "../src/config";
import type { DiscordRest } from "../src/discord/rest";
import { createDiscordInteractionHandler, type DiscordInteractions } from "../src/discord/interactions";
import { createLogger } from "../src/log";
import type { WorkerClient } from "../src/worker-client";

const dirs: string[] = [];
const envBackup = new Map<string, string | undefined>();

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    if (!envBackup.has(key)) envBackup.set(key, process.env[key]);
    process.env[key] = value;
  }
}

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-gateway-multi-"));
  dirs.push(dir);
  return dir;
}

function configYaml(id: string | undefined, overrides: Record<string, string> = {}): string {
  return `${id === undefined ? "" : `id: ${id}\n`}discord:
  tokenEnv: ${overrides.tokenEnv ?? `${id?.toUpperCase()}_DISCORD_BOT_TOKEN`}
  intents: [GUILDS, GUILD_MESSAGES, MESSAGE_CONTENT]
events:
  forward: [MESSAGE_CREATE]
message:
  requireMention: false
  ignoreBots: true
  audio:
    mode: off
inbound:
  url: http://agent-${id}:8080
  authEnv: ${overrides.authEnv ?? `${id?.toUpperCase()}_GATEWAY_TOKEN`}
  payload: chat
  timeoutMs: 15000
  retry: { attempts: 1, backoffMs: 0 }
interactions:
  enabled: false
  prefix: ${id}
commands: []
typing:
  enabled: true
  intervalMs: 8000
logging:
  level: info
`;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envBackup.clear();
});

describe("loadAgentConfigs", () => {
  test("loads a directory of per-agent YAML files", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "alpha.yaml"), configYaml("alpha"));
    writeFileSync(join(dir, "beta.yaml"), configYaml("beta"));
    setEnv({
      ALPHA_DISCORD_BOT_TOKEN: "alpha-bot",
      ALPHA_GATEWAY_TOKEN: "alpha-gw",
      BETA_DISCORD_BOT_TOKEN: "beta-bot",
      BETA_GATEWAY_TOKEN: "beta-gw",
    });

    const configs = loadAgentConfigs(dir);

    expect(configs.map((cfg) => cfg.id)).toEqual(["alpha", "beta"]);
    expect(configs[0]!.inbound.url).toBe("http://agent-alpha:8080");
  });

  test("rejects duplicate agent ids", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.yaml"), configYaml("same"));
    writeFileSync(join(dir, "b.yaml"), configYaml("same"));
    setEnv({
      SAME_DISCORD_BOT_TOKEN: "one-bot",
      SAME_GATEWAY_TOKEN: "one-gw",
    });

    expect(() => loadAgentConfigs(dir)).toThrow('duplicate agent id "same"');
  });

  test("rejects two agents sharing a Discord bot token", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.yaml"), configYaml("alpha"));
    writeFileSync(join(dir, "b.yaml"), configYaml("beta"));
    setEnv({
      ALPHA_DISCORD_BOT_TOKEN: "shared-bot",
      ALPHA_GATEWAY_TOKEN: "alpha-gw",
      BETA_DISCORD_BOT_TOKEN: "shared-bot",
      BETA_GATEWAY_TOKEN: "beta-gw",
    });

    expect(() => loadAgentConfigs(dir)).toThrow('share a Discord bot token');
  });

  test("requires an id in directory mode", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.yaml"), configYaml(undefined, { tokenEnv: "A_DISCORD_BOT_TOKEN", authEnv: "A_GATEWAY_TOKEN" }));
    setEnv({ A_DISCORD_BOT_TOKEN: "bot", A_GATEWAY_TOKEN: "gw" });

    expect(() => loadAgentConfigs(dir)).toThrow("id is required");
  });

  test("requires a host when interactions are enabled in directory mode", () => {
    const dir = makeDir();
    const yaml = configYaml("alpha").replace(
      "discord:\n  tokenEnv: ALPHA_DISCORD_BOT_TOKEN\n",
      "discord:\n  tokenEnv: ALPHA_DISCORD_BOT_TOKEN\n  applicationIdEnv: ALPHA_DISCORD_APPLICATION_ID\n  publicKeyEnv: ALPHA_DISCORD_PUBLIC_KEY\n",
    ).replace(
      "interactions:\n  enabled: false\n  prefix: alpha",
      "interactions:\n  enabled: true\n  prefix: alpha",
    );
    writeFileSync(join(dir, "alpha.yaml"), yaml);
    setEnv({
      ALPHA_DISCORD_BOT_TOKEN: "alpha-bot",
      ALPHA_GATEWAY_TOKEN: "alpha-gw",
      ALPHA_DISCORD_APPLICATION_ID: "123",
      ALPHA_DISCORD_PUBLIC_KEY: "00",
    });

    expect(() => loadAgentConfigs(dir)).toThrow("interactions.host");
  });
});

function restSpy(sends: string[]): DiscordRest {
  return {
    sendMessage: async (channelId: string, content: string) => {
      sends.push(`${channelId}:${content}`);
      return { id: "m1" };
    },
  } as unknown as DiscordRest;
}

function context(id: string, token: string, sends: string[], extra: Partial<MultiAgentContext> = {}): MultiAgentContext {
  return {
    id,
    token,
    rest: restSpy(sends),
    health: () => ({ socket: "ready", intents: 33281, stt: false, worker: `http://agent-${id}:8080`, botId: `${id}-bot` }),
    ...extra,
  };
}

describe("createMultiAgentApp", () => {
  test("aggregate health lists every agent", async () => {
    const app = createMultiAgentApp([context("alpha", "a-token", []), context("beta", "b-token", [])], { version: "v1.2.3" });
    const res = await app.request("/health");
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.version).toBe("v1.2.3");
    expect(body.agents.map((a: any) => a.id)).toEqual(["alpha", "beta"]);
  });

  test("per-agent health requires that agent's token", async () => {
    const app = createMultiAgentApp([context("alpha", "a-token", []), context("beta", "b-token", [])], { version: "v1.2.3" });

    expect((await app.request("/agents/alpha/health")).status).toBe(401);
    expect((await app.request("/agents/alpha/health", { headers: { Authorization: "Bearer b-token" } })).status).toBe(401);

    const ok = await app.request("/agents/alpha/health", { headers: { Authorization: "Bearer a-token" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, id: "alpha", version: "v1.2.3", socket: "ready" });
  });

  test("worker routes are namespaced and use the agent's own Discord client", async () => {
    const sends: string[] = [];
    const app = createMultiAgentApp([context("alpha", "a-token", sends), context("beta", "b-token", [])]);

    const wrong = await app.request("/agents/alpha/send", {
      method: "POST",
      headers: { Authorization: "Bearer b-token", "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: "discord:c1", body: "hello" }),
    });
    expect(wrong.status).toBe(401);

    const ok = await app.request("/agents/alpha/send", {
      method: "POST",
      headers: { Authorization: "Bearer a-token", "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: "discord:c1", body: "hello" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sent: true, messageId: "m1" });
    expect(sends).toEqual(["c1:hello"]);

    expect((await app.request("/send")).status).toBe(404);
    expect((await app.request("/agents/nope/send")).status).toBe(404);
  });
});

describe("createPublicInteractionsApp", () => {
  const interactions = (host: string): DiscordInteractions => ({
    route: { host, path: "/chase/interactions" },
    handle: createDiscordInteractionHandler({
      publicKey: "00",
      applicationId: "123",
      worker: { forwardInteraction: async () => null },
      rest: { followUpInteraction: async () => {} },
      prefix: "chase",
      defer: true,
      deferWindowMs: 1500,
    }),
  });

  test("routes by host and path, rejecting unknown hosts", async () => {
    const app = createPublicInteractionsApp([
      context("chase", "token", [], { interactions: interactions("agent-gateway.jlai.ca") }),
    ]);

    const unknown = await app.request("https://other.jlai.ca/chase/interactions", { method: "POST", body: "{}" });
    expect(unknown.status).toBe(404);

    const wrongPath = await app.request("https://agent-gateway.jlai.ca/interactions", { method: "POST", body: "{}" });
    expect(wrongPath.status).toBe(404);

    const get = await app.request("https://agent-gateway.jlai.ca/chase/interactions");
    expect(get.status).toBe(405);

    const routed = await app.request("https://agent-gateway.jlai.ca/chase/interactions", { method: "POST", body: "{}" });
    expect(routed.status).toBe(401);
  });
});

describe("typing disabled", () => {
  test("chat turns skip the typing ticker when typing.enabled is false", async () => {
    const events: string[] = [];
    const rest = {
      sendMessage: async (channelId: string, content: string) => {
        events.push(`send:${channelId}:${content}`);
        return { id: "m1" };
      },
    } as unknown as DiscordRest;
    const worker = { runTurn: async () => ({ text: "answer" }) } as unknown as WorkerClient;

    await handleMessage(
      {
        rest,
        worker,
        log: createLogger("test", { level: "error", write: () => {} }),
        botUserId: "bot",
        transcribe: null,
        filter: { ignoreBots: true, requireMention: false, audioExempt: false },
        typingEnabled: false,
        startTicker: () => {
          events.push("typing");
          return () => events.push("cancel");
        },
      },
      {
        channel_id: "c1",
        content: "hi",
        author: { id: "1", username: "user", bot: false },
        mentions: [],
        attachments: [],
      },
      "MESSAGE_CREATE",
    );

    expect(events).toEqual(["send:c1:answer"]);
  });
});
