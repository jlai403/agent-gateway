import { afterEach, describe, expect, test } from "bun:test";

import { rawConfig } from "./support";

const GATEWAY_DIR = `${import.meta.dir}/..`;
const servers: { stop(force?: boolean): void }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

describe("provision CLI against the admin API", () => {
  test("check reads agents from GET /admin/agents and reports no drift", async () => {
    const config = rawConfig("alpha", {
      commands: [{ name: "ping", description: "Ping" }],
    });
    const admin = Bun.serve({
      port: 0,
      fetch(request): Response {
        if (request.method === "GET" && new URL(request.url).pathname === "/admin/agents") {
          return Response.json({
            agents: [
              {
                id: "alpha",
                config,
                createdAt: "2027-01-01T00:00:00.000Z",
                updatedAt: "2027-01-01T00:00:00.000Z",
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(admin);

    const discord = Bun.serve({
      port: 0,
      fetch(request): Response {
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path === "/users/@me") {
          return Response.json({ id: "bot-1", username: "mock-bot" });
        }
        if (request.method === "GET" && path === "/applications/@me") {
          return Response.json({ id: "app-1", name: "Mock App", interactions_endpoint_url: null });
        }
        if (request.method === "GET" && path === "/applications/app-1/commands") {
          return Response.json([{ name: "ping", description: "Ping", options: [] }]);
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(discord);

    const proc = Bun.spawn([process.execPath, "scripts/provision.ts", "check"], {
      cwd: GATEWAY_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        GATEWAY_ADMIN_URL: `http://127.0.0.1:${admin.port}`,
        DISCORD_API_BASE: `http://127.0.0.1:${discord.port}`,
        ALPHA_DISCORD_BOT_TOKEN: "alpha-token",
      },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(code, `${stdout}${stderr}`).toBe(0);
    expect(stdout).toContain("[alpha] OK: no drift");
  });
});
