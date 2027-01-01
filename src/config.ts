import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { ConflictError, ValidationError } from "./errors";

export const INTENT_BITS: Readonly<Record<string, number>> = Object.freeze({
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_EMOJIS_AND_STICKERS: 1 << 3,
  GUILD_INTEGRATIONS: 1 << 4,
  GUILD_WEBHOOKS: 1 << 5,
  GUILD_INVITES: 1 << 6,
  GUILD_VOICE_STATES: 1 << 7,
  GUILD_PRESENCES: 1 << 8,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  GUILD_MESSAGE_TYPING: 1 << 11,
  DIRECT_MESSAGES: 1 << 12,
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  DIRECT_MESSAGE_TYPING: 1 << 14,
  MESSAGE_CONTENT: 1 << 15,
});

const IntentName = z.enum(Object.keys(INTENT_BITS) as [string, ...string[]]);
const AgentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

const AudioSchema = z
  .object({
    mode: z.enum(["off", "transcribe"]).default("off"),
    endpointEnv: z.string().optional(),
    prefix: z.string().default("[voice note] "),
  })
  .strict();

const MessageSchema = z
  .object({
    requireMention: z.boolean().default(false),
    ignoreBots: z.boolean().default(true),
    audio: AudioSchema.default({ mode: "off", prefix: "[voice note] " } as any),
  })
  .strict()
  .default({ requireMention: false, ignoreBots: true, audio: { mode: "off", prefix: "[voice note] " } } as any);

const InboundSchema = z
  .object({
    url: z.string().url(),
    authEnv: z.string(),
    payload: z.enum(["event", "chat"]).default("event"),
    timeoutMs: z.number().int().positive().default(90000),
    retry: z.object({ attempts: z.number().int().min(1).default(3), backoffMs: z.number().int().min(0).default(500) }).strict().default({ attempts: 3, backoffMs: 500 }),
  })
  .strict();

const InteractionsSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().min(1).optional(),
    path: z.string().default("/interactions"),
    url: z.string().url().optional(),
    prefix: z.string().min(1),
    defer: z.boolean().default(true),
    deferWindowMs: z.number().int().min(0).default(1500),
  })
  .strict();

const OptionSchema = z
  .object({
    type: z.number().int(),
    name: z.string().min(1),
    description: z.string().min(1),
    required: z.boolean().optional(),
  })
  .strict();

const CommandSchema = z
  .object({
    name: z.string().min(1).regex(/^[a-z0-9_-]{1,32}$/),
    description: z.string().min(1).max(100),
    options: z.array(OptionSchema).optional(),
  })
  .strict();

const LoggingSchema = z
  .object({
    level: z.enum(["debug", "info", "warn", "error"]).optional(),
    ship: z.boolean().default(false),
  })
  .strict();

const ConfigSchema = z
  .object({
    id: AgentIdSchema.optional(),
    discord: z
      .object({
        tokenEnv: z.string().min(1),
        applicationIdEnv: z.string().min(1).optional(),
        publicKeyEnv: z.string().min(1).optional(),
        intents: z.array(IntentName).min(1),
      })
      .strict(),
    events: z
      .object({
        forward: z.array(z.string()).default([]),
        channels: z.array(z.string()).default([]),
      })
      .strict()
      .default({ forward: [], channels: [] }),
    message: MessageSchema.default({ requireMention: false, ignoreBots: true, audio: { mode: "off", prefix: "[voice note] " } } as any),
    inbound: InboundSchema,
    interactions: InteractionsSchema,
    presence: z
      .object({
        status: z.enum(["online", "idle", "dnd", "invisible"]).default("online"),
        activities: z.array(z.object({ name: z.string().min(1), type: z.number().int().min(0).max(5) })).default([]),
      })
      .strict()
      .optional(),
    commands: z.array(CommandSchema).default([]),
    typing: z.object({ enabled: z.boolean().default(true), intervalMs: z.number().int().positive().default(8000) }).strict().default({ enabled: true, intervalMs: 8000 }),
    logging: LoggingSchema.default({ ship: false } as any),
  })
  .strict();

export type GatewayConfig = z.infer<typeof ConfigSchema>;
export type AgentConfig = GatewayConfig & { id: string };

export type ParseAgentConfigOptions = {
  expectedId?: string;
  defaultId?: string;
  source?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configError(options: ParseAgentConfigOptions, message: string): ValidationError {
  return new ValidationError(`invalid config${options.source ? ` ${options.source}` : ""}: ${message}`);
}

export function resolveEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`config references env "${name}" but it is not set`);
  return v;
}

export function parseAgentConfig(raw: unknown, options: ParseAgentConfigOptions = {}): AgentConfig {
  let input = raw;
  if (options.expectedId !== undefined) {
    if (!isRecord(raw)) throw configError(options, "expected a JSON object");
    const bodyId = raw.id;
    if (bodyId !== undefined && bodyId !== options.expectedId) {
      throw configError(options, `id is immutable: body id "${String(bodyId)}" does not match path id "${options.expectedId}"`);
    }
    input = { ...raw, id: options.expectedId };
  } else if (options.defaultId !== undefined && isRecord(raw) && raw.id === undefined) {
    input = { ...raw, id: options.defaultId };
  }

  const parsed = ConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "<root>"}: ${i.message}`).join("\n");
    throw new ValidationError(`invalid config${options.source ? ` ${options.source}` : ""}:\n${issues}`);
  }
  const cfg = parsed.data;
  if (!cfg.id) throw configError(options, "id is required");
  if (cfg.interactions.enabled) {
    if (!cfg.discord.applicationIdEnv) throw configError(options, "interactions.enabled requires discord.applicationIdEnv");
    if (!cfg.discord.publicKeyEnv) throw configError(options, "interactions.enabled requires discord.publicKeyEnv");
    if (!cfg.interactions.host) throw configError(options, "interactions.enabled requires interactions.host");
  }

  try {
    resolveEnv(cfg.discord.tokenEnv);
    resolveEnv(cfg.inbound.authEnv);
    if (cfg.interactions.enabled) {
      if (cfg.discord.applicationIdEnv) resolveEnv(cfg.discord.applicationIdEnv);
      if (cfg.discord.publicKeyEnv) resolveEnv(cfg.discord.publicKeyEnv);
    }
    if (cfg.message.audio.mode === "transcribe" && cfg.message.audio.endpointEnv) resolveEnv(cfg.message.audio.endpointEnv);
  } catch (err) {
    throw configError(options, err instanceof Error ? err.message : String(err));
  }

  return { ...cfg, id: cfg.id };
}

export function assertNoConflicts(next: AgentConfig[], existing: AgentConfig[]): void {
  const nextIds = new Set<string>();
  for (const cfg of next) {
    if (nextIds.has(cfg.id)) throw new ConflictError(`duplicate agent id "${cfg.id}"`);
    nextIds.add(cfg.id);
  }

  const combined = [...existing.filter((cfg) => !nextIds.has(cfg.id)), ...next];

  const tokens = new Map<string, string>();
  for (const cfg of combined) {
    let token: string;
    try {
      token = resolveEnv(cfg.discord.tokenEnv);
    } catch {
      continue;
    }
    const previous = tokens.get(token);
    if (previous && previous !== cfg.id) throw new ConflictError(`agents "${previous}" and "${cfg.id}" share a Discord bot token`);
    tokens.set(token, cfg.id);
  }

  const routes = new Map<string, string>();
  for (const cfg of combined) {
    if (!cfg.interactions.enabled || !cfg.interactions.host) continue;
    const key = `${cfg.interactions.host.toLowerCase()}\n${cfg.interactions.path}`;
    const previous = routes.get(key);
    if (previous && previous !== cfg.id) {
      throw new ConflictError(`agents "${previous}" and "${cfg.id}" collide on interactions host/path`);
    }
    routes.set(key, cfg.id);
  }
}

export function readConfigDocument(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ValidationError(`failed to read config ${path}: ${msg}`);
  }
  try {
    return path.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ValidationError(`failed to parse config ${path}: ${msg}`);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function configFiles(path: string): string[] {
  if (!isDirectory(path)) return [path];
  return readdirSync(path)
    .filter((name) => /\.(ya?ml|json)$/.test(name))
    .sort()
    .map((name) => join(path, name));
}

export function loadAgentConfigs(path: string): AgentConfig[] {
  const directory = isDirectory(path);
  const files = configFiles(path);
  if (files.length === 0) throw new Error(`no agent configs found in ${path}`);

  const agents: AgentConfig[] = files.map((file) => {
    const raw = readConfigDocument(file);
    if (directory && (!isRecord(raw) || raw.id === undefined)) {
      throw new Error(`invalid config ${file}: id is required in a config directory`);
    }
    return parseAgentConfig(raw, directory ? { source: file } : { source: file, defaultId: "default" });
  });

  assertNoConflicts(agents, []);
  return agents;
}

export function intentsFrom(cfg: GatewayConfig): number {
  return cfg.discord.intents.reduce((acc, name) => acc | INTENT_BITS[name], 0);
}
