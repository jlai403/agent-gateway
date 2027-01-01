import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startMultiMockDiscord, startRestCapture, type MultiMockDiscord, type RestCapture } from "./mock-discord";
import { envFor, rawConfig } from "./support";

const GATEWAY_DIR = `${import.meta.dir}/..`;
const ALPHA_TOKEN = "alpha-bot-token";
const BETA_TOKEN = "beta-bot-token";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: (): Response => new Response("probe") });
  const port = probe.port;
  if (typeof port !== "number") throw new Error("probe server was not assigned a port");
  probe.stop(true);
  return port;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000, context = "condition"): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${context}`);
    await Bun.sleep(10);
  }
}

async function drain(stream: ReadableStream<Uint8Array>, lines: string[]): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const complete = pending.split("\n");
      pending = complete.pop() ?? "";
      for (const line of complete) if (line.trim() !== "") lines.push(line);
    }
  } catch {}
}

type GatewayProcess = {
  proc: ReturnType<typeof Bun.spawn>;
  internalPort: number;
  publicPort: number;
  lines: string[];
};

function startGateway(dbPath: string, mock: MultiMockDiscord, rest: RestCapture): GatewayProcess {
  const internalPort = freePort();
  const publicPort = freePort();
  const lines: string[] = [];
  const proc = Bun.spawn([process.execPath, "src/index.ts"], {
    cwd: GATEWAY_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...envFor("alpha", "beta"),
      PATH: process.env.PATH ?? "",
      GATEWAY_DB: dbPath,
      INTERNAL_PORT: String(internalPort),
      PUBLIC_PORT: String(publicPort),
      DISCORD_GATEWAY_URL: `ws://127.0.0.1:${mock.port}/`,
      DISCORD_API_BASE: `http://127.0.0.1:${rest.port}`,
      LOG_LEVEL: "info",
    },
  });
  void drain(proc.stdout, lines);
  void drain(proc.stderr, lines);
  cleanups.push(async () => {
    proc.kill();
    await proc.exited;
  });
  return { proc, internalPort, publicPort, lines };
}

async function health(internalPort: number): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${internalPort}/health`);
  return res.json();
}

describe("admin e2e against mock Discord", () => {
  test("add/update/delete agents while running only touches the affected socket and survives restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-gateway-admin-e2e-"));
    const dbPath = join(dir, "gateway.db");
    const mock = startMultiMockDiscord({
      accounts: [
        { token: ALPHA_TOKEN, botUserId: "alpha-bot" },
        { token: BETA_TOKEN, botUserId: "beta-bot" },
      ],
      heartbeatIntervalMs: 200,
    });
    const rest = startRestCapture({ botUserId: "mock-bot" });
    cleanups.push(async () => {
      await mock.close();
      await rest.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const first = startGateway(dbPath, mock, rest);
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${first.internalPort}/health`)).ok;
      } catch {
        return false;
      }
    }, 5000, "first /health");
    await waitFor(
      () => first.lines.some((line) => line.includes("unauthenticated")),
      3000,
      "unauthenticated admin warning",
    );

    const putAgent = (id: string, body: unknown) =>
      fetch(`http://127.0.0.1:${first.internalPort}/admin/agents/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await putAgent("alpha", rawConfig("alpha"))).status).toBe(201);
    await waitFor(() => mock.identifies(ALPHA_TOKEN) >= 1, 5000, "alpha IDENTIFY");
    await waitFor(async () => {
      const body = await health(first.internalPort);
      return body.agents.some((agent: any) => agent.id === "alpha" && agent.status === "ready");
    }, 5000, "alpha ready");

    expect((await putAgent("beta", rawConfig("beta"))).status).toBe(201);
    await waitFor(() => mock.identifies(BETA_TOKEN) >= 1, 5000, "beta IDENTIFY");
    await waitFor(async () => {
      const body = await health(first.internalPort);
      return body.agents.some((agent: any) => agent.id === "beta" && agent.status === "ready");
    }, 5000, "beta ready");
    expect(mock.identifies(ALPHA_TOKEN)).toBe(1);
    expect(mock.closes(ALPHA_TOKEN)).toBe(0);

    expect((await putAgent("alpha", rawConfig("alpha", { inbound: { url: "http://worker-alpha-v2:8080" } }))).status).toBe(200);
    await waitFor(() => mock.identifies(ALPHA_TOKEN) >= 2, 5000, "alpha re-IDENTIFY");
    await waitFor(() => mock.closes(ALPHA_TOKEN) >= 1, 5000, "old alpha socket closed");
    await waitFor(async () => {
      const body = await health(first.internalPort);
      return body.agents.some((agent: any) => agent.id === "alpha" && agent.status === "ready");
    }, 5000, "new alpha ready");
    expect(mock.identifies(BETA_TOKEN)).toBe(1);
    expect(mock.closes(BETA_TOKEN)).toBe(0);
    expect(mock.isOpen(BETA_TOKEN)).toBe(true);

    const betaHealth = await fetch(`http://127.0.0.1:${first.internalPort}/agents/beta/health`, {
      headers: { Authorization: "Bearer beta-gateway-token" },
    });
    expect(betaHealth.status).toBe(200);

    expect((await fetch(`http://127.0.0.1:${first.internalPort}/admin/agents/alpha`, { method: "DELETE" })).status).toBe(200);
    await waitFor(async () => (await fetch(`http://127.0.0.1:${first.internalPort}/admin/agents/alpha`)).status === 404, 3000, "alpha deleted");
    expect((await fetch(`http://127.0.0.1:${first.internalPort}/agents/alpha/health`)).status).toBe(404);
    expect(mock.identifies(BETA_TOKEN)).toBe(1);
    expect(mock.closes(BETA_TOKEN)).toBe(0);
    expect(mock.isOpen(BETA_TOKEN)).toBe(true);

    first.proc.kill();
    await first.proc.exited;

    const second = startGateway(dbPath, mock, rest);
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${second.internalPort}/health`)).ok;
      } catch {
        return false;
      }
    }, 5000, "second /health");
    const listed = (await (await fetch(`http://127.0.0.1:${second.internalPort}/admin/agents`)).json()) as { agents: any[] };
    expect(listed.agents.map((agent) => agent.id)).toEqual(["beta"]);
    await waitFor(() => mock.identifies(BETA_TOKEN) >= 2, 5000, "beta re-IDENTIFY after restart");
    await waitFor(async () => {
      const body = await health(second.internalPort);
      return body.agents.some((agent: any) => agent.id === "beta" && agent.status === "ready");
    }, 5000, "beta ready after restart");
    expect((await fetch(`http://127.0.0.1:${second.internalPort}/agents/alpha/health`)).status).toBe(404);
  }, 30000);
});
