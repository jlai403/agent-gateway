#!/usr/bin/env bun

import { parseArgs } from "node:util";

import type { AgentConfig } from "../src/config";

const DEFAULT_ADMIN_URL = "http://127.0.0.1:8090";
const PERMISSIONS = 1024 | 2048 | 16384 | 65536 | 64;

function discordApiBase(): string {
  return process.env.DISCORD_API_BASE ?? "https://discord.com/api/v10";
}

function token(cfg: AgentConfig): string {
  const t = process.env[cfg.discord.tokenEnv];
  if (!t) throw new Error(`${cfg.discord.tokenEnv} is not set`);
  return t;
}

async function discord(
  cfg: AgentConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${discordApiBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${token(cfg)}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json, text };
}

async function fetchAgents(): Promise<AgentConfig[]> {
  const base = (process.env.GATEWAY_ADMIN_URL ?? DEFAULT_ADMIN_URL).replace(/\/$/, "");
  const res = await fetch(`${base}/admin/agents`);
  if (!res.ok) throw new Error(`GET ${base}/admin/agents failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { agents?: Array<{ id?: string; config?: AgentConfig }> };
  if (!Array.isArray(body.agents)) throw new Error("GET /admin/agents returned an unexpected payload");
  return body.agents.map((entry) => {
    const config = entry.config;
    if (!config || typeof config !== "object") throw new Error(`agent "${entry.id ?? "?"}" has no config`);
    return { ...config, id: config.id ?? entry.id ?? "" } as AgentConfig;
  });
}

async function check(cfg: AgentConfig): Promise<number> {
  const me = await discord(cfg, "GET", "/users/@me");
  if (!me.json?.id) {
    console.error(`[${cfg.id}] token invalid:`, me.text);
    return 1;
  }
  const app = await discord(cfg, "GET", "/applications/@me");
  if (!app.json?.id) {
    console.error(`[${cfg.id}] application fetch failed:`, app.text);
    return 1;
  }
  const remote = await discord(cfg, "GET", `/applications/${app.json.id}/commands`);
  const local = cfg.commands.map((c) => ({ name: c.name, description: c.description, options: c.options ?? [] }));
  const remoteNames = (remote.json ?? []).map((c: any) => c.name).sort();
  const localNames = local.map((c) => c.name).sort();
  const drift = JSON.stringify(remoteNames) !== JSON.stringify(localNames);

  console.log(`[${cfg.id}] bot:        ${me.json.username} (${me.json.id})`);
  console.log(`[${cfg.id}] app:        ${app.json.name} (${app.json.id})`);
  console.log(`[${cfg.id}] interactions: ${app.json.interactions_endpoint_url ?? "(unset)"}`);
  console.log(`[${cfg.id}] commands remote: ${remoteNames.join(", ") || "(none)"}`);
  console.log(`[${cfg.id}] commands local:  ${localNames.join(", ") || "(none)"}`);
  if (drift) {
    console.error(`[${cfg.id}] DRIFT: command set differs from config`);
    return 1;
  }
  console.log(`[${cfg.id}] OK: no drift`);
  return 0;
}

async function apply(cfg: AgentConfig, dryRun: boolean): Promise<number> {
  const app = await discord(cfg, "GET", "/applications/@me");
  if (!app.json?.id) {
    console.error(`[${cfg.id}] application fetch failed:`, app.text);
    return 1;
  }
  const appId = app.json.id as string;

  const publicBase = cfg.interactions.host
    ? `https://${cfg.interactions.host}`
    : process.env.PUBLIC_URL;
  if (publicBase && cfg.interactions.enabled) {
    const url = `${publicBase.replace(/\/$/, "")}${cfg.interactions.path}`;
    if (dryRun) console.log(`[${cfg.id}] [dry-run] PATCH /applications/@me interactions_endpoint_url=${url}`);
    else {
      const r = await discord(cfg, "PATCH", "/applications/@me", { interactions_endpoint_url: url });
      if (r.status >= 400) {
        console.error(`[${cfg.id}] patch failed:`, r.text);
        return 1;
      }
      console.log(`[${cfg.id}] interactions_endpoint_url = ${url}`);
    }
  }

  const body = cfg.commands.map((c) => ({ name: c.name, description: c.description, options: c.options ?? [], type: 1 }));
  if (dryRun) console.log(`[${cfg.id}] [dry-run] PUT /applications/${appId}/commands (${body.length} commands)`);
  else {
    const r = await discord(cfg, "PUT", `/applications/${appId}/commands`, body);
    if (r.status >= 400) {
      console.error(`[${cfg.id}] command sync failed:`, r.text);
      return 1;
    }
    console.log(`[${cfg.id}] synced ${body.length} commands`);
  }
  return 0;
}

function invite(cfg: AgentConfig): number {
  const envName = cfg.discord.applicationIdEnv;
  const clientId = envName ? process.env[envName] : undefined;
  if (!clientId) {
    console.error(`[${cfg.id}] ${envName ?? "applicationIdEnv"} is not set`);
    return 1;
  }
  const guild = process.env.DISCORD_GUILD_ID;
  const url = `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=${PERMISSIONS}&scope=bot%20applications.commands${guild ? `&guild_id=${guild}` : ""}`;
  console.log(`[${cfg.id}] ${url}`);
  return 0;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      "dry-run": { type: "boolean", default: false },
      agent: { type: "string" },
    },
    allowPositionals: true,
  });
  const cmd = positionals[0];
  if (cmd !== "check" && cmd !== "apply" && cmd !== "invite") {
    console.error("usage: provision check|apply [--dry-run]|invite [--agent <id>]");
    process.exit(2);
  }

  const all = await fetchAgents();
  const configs = values.agent ? all.filter((cfg) => cfg.id === values.agent) : all;
  if (configs.length === 0) {
    console.error(`no agent matching "${values.agent}"`);
    process.exit(2);
  }

  let code = 0;
  for (const cfg of configs) {
    const result =
      cmd === "check" ? await check(cfg) : cmd === "apply" ? await apply(cfg, values["dry-run"] === true) : invite(cfg);
    if (result !== 0) code = result;
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
