import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startMockDiscord, startRestCapture, type MockDiscord, type RestCapture } from "./mock-discord";

const BOT_TOKEN = "alpha-bot-token";
const GATEWAY_TOKEN = "alpha-gateway-token";
const BOT_USER_ID = "alpha-bot";
const GATEWAY_DIR = `${import.meta.dir}/..`;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: (): Response => new Response("probe") });
  const port = probe.port;
  if (typeof port !== "number") throw new Error("probe server was not assigned a port");
  probe.stop(true);
  return port;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000, context = "condition"): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${context}`);
    await Bun.sleep(10);
  }
}

type InboundCall = { auth: string | null; body: unknown };

function startWorker(): { port: number; calls: InboundCall[]; close(): Promise<void> } {
  const calls: InboundCall[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request): Promise<Response> {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/inbound") {
        return new Response("not found", { status: 404 });
      }
      calls.push({ auth: request.headers.get("Authorization"), body: await request.json() });
      return Response.json({ text: "hi back" });
    },
  });
  return { port: server.port!, calls, close: async () => { server.stop(true); } };
}

function writeConfig(dir: string, workerPort: number): void {
  writeFileSync(
    join(dir, "alpha.yaml"),
    `id: alpha
discord:
  tokenEnv: ALPHA_DISCORD_BOT_TOKEN
  intents: [GUILDS, GUILD_MESSAGES, MESSAGE_CONTENT]
events:
  forward: [MESSAGE_CREATE]
message:
  requireMention: false
  ignoreBots: true
  audio:
    mode: off
inbound:
  url: http://127.0.0.1:${workerPort}
  authEnv: ALPHA_GATEWAY_TOKEN
  payload: chat
  timeoutMs: 5000
  retry: { attempts: 1, backoffMs: 0 }
interactions:
  enabled: false
  prefix: alpha
commands: []
typing:
  enabled: false
  intervalMs: 8000
logging:
  level: info
`,
  );
}

describe("multi-agent runtime", () => {
  test("starts one process for a config directory and routes chat through the Agent route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-gateway-dir-"));
    const worker = startWorker();
    const mock = startMockDiscord({ token: BOT_TOKEN, botUserId: BOT_USER_ID, heartbeatIntervalMs: 200 }) as MockDiscord;
    const rest = startRestCapture({ botUserId: BOT_USER_ID }) as RestCapture;
    writeConfig(dir, worker.port);
    const internalPort = freePort();
    const publicPort = freePort();
    const dbPath = join(dir, "gateway.db");
    const proc = Bun.spawn([process.execPath, "src/index.ts"], {
      cwd: GATEWAY_DIR,
      stdout: "ignore",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        ALPHA_DISCORD_BOT_TOKEN: BOT_TOKEN,
        ALPHA_GATEWAY_TOKEN: GATEWAY_TOKEN,
        GATEWAY_DB: dbPath,
        INTERNAL_PORT: String(internalPort),
        PUBLIC_PORT: String(publicPort),
        DISCORD_GATEWAY_URL: `ws://127.0.0.1:${mock.port}/`,
        DISCORD_API_BASE: `http://127.0.0.1:${rest.port}`,
        LOG_LEVEL: "error",
      },
    });
    cleanups.push(async () => {
      proc.kill();
      await mock.close();
      await rest.close();
      await worker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${internalPort}/health`)).ok;
      } catch {
        return false;
      }
    }, 3000, "internal /health");
    const imported = Bun.spawn([process.execPath, "scripts/import.ts", dir], {
      cwd: GATEWAY_DIR,
      stdout: "ignore",
      stderr: "ignore",
      env: { PATH: process.env.PATH ?? "", GATEWAY_ADMIN_URL: `http://127.0.0.1:${internalPort}` },
    });
    expect(await imported.exited).toBe(0);
    await waitFor(() => mock.events.some((event) => event.op === 2), 3000, "IDENTIFY");

    const health = await fetch(`http://127.0.0.1:${internalPort}/agents/alpha/health`, {
      headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, id: "alpha", intents: 33281 });

    mock.pushMessage({
      channel_id: "c1",
      content: "hello",
      author: { id: "u1", username: "user", bot: false },
      mentions: [],
      attachments: [],
    });

    await waitFor(() => worker.calls.length === 1, 3000, "worker /inbound call");
    expect(worker.calls[0]!.auth).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(worker.calls[0]!.body).toMatchObject({ chatId: "discord:c1", text: "hello" });
    await waitFor(() => rest.calls.some((call) => call.method === "POST" && call.path === "/channels/c1/messages"), 3000, "discord send");
  });
});
