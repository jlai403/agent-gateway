import type { InboundMessage } from "./discord/messages";
import { createLogger, type Logger } from "./log";

export type TurnResult = { text?: string; error?: string; retryable?: boolean };

export type WorkerRetry = { attempts: number; backoffMs: number };

export type WorkerClientOptions = {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retry?: WorkerRetry;
  log?: Logger;
};

const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([404, 502]);
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_RETRY: WorkerRetry = { attempts: 1, backoffMs: 0 };
const MAX_DETAIL_CHARS = 200;

export function detailFromBody(body: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  let message = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    const fromJson = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : undefined;
    if (!fromJson) return undefined;
    message = fromJson;
  } catch {}
  const oneLine = message.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > MAX_DETAIL_CHARS ? `${oneLine.slice(0, MAX_DETAIL_CHARS)}…` : oneLine;
}

export class WorkerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retry: WorkerRetry;
  private readonly log: Logger;

  constructor(opts: WorkerClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = opts.retry ?? DEFAULT_RETRY;
    this.log = opts.log ?? createLogger("worker");
  }

  async runTurn(msg: InboundMessage): Promise<TurnResult> {
    try {
      return await this.post("/inbound", { chatId: msg.chatId, speaker: msg.speaker, text: msg.text, attachment: msg.attachment }, async (res) => {
        if (res.ok) {
          const json = (await res.json()) as { text?: string };
          return { text: json.text };
        }
        const detail = detailFromBody(await res.text().catch(() => ""));
        const error = detail ? `worker HTTP ${res.status}: ${detail}` : `worker HTTP ${res.status}`;
        return RETRYABLE_STATUSES.has(res.status) ? { error, retryable: true } : { error };
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { error: `worker timed out after ${this.timeoutMs}ms`, retryable: true };
      }
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async forwardEvent(type: string, event: unknown): Promise<void> {
    const channelId = (event as { channel_id?: string } | null)?.channel_id;
    const guildId = (event as { guild_id?: string } | null)?.guild_id;
    const body = { type, channelId, guildId, event };
    for (let i = 0; i < this.retry.attempts; i += 1) {
      try {
        await this.post("/discord/events", body, async (res) => {
          if (res.ok) return;
          if (res.status === 404 || res.status === 502) {
            this.log.warn(`consumer not ready (${res.status}) for ${type}`);
            return;
          }
          this.log.warn(`consumer returned ${res.status} for ${type}`);
        });
        return;
      } catch (err) {
        this.log.warn(`forward ${type} failed (attempt ${i + 1}/${this.retry.attempts})`, err);
        if (i < this.retry.attempts - 1) await Bun.sleep(this.retry.backoffMs);
      }
    }
  }

  async forwardInteraction(interaction: unknown): Promise<unknown | null> {
    try {
      return await this.post("/discord/interactions", { type: "INTERACTION", interaction }, async (res) => {
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          this.log.warn(`consumer returned ${res.status}`, text.slice(0, 300));
          return null;
        }
        return await res.json().catch(() => null);
      });
    } catch (err) {
      this.log.warn("consumer forward failed", err);
      return null;
    }
  }

  async shipLogs(lines: string[]): Promise<void> {
    await this.post("/log", { lines }, async (res) => {
      if (!res.ok) throw new Error(`worker HTTP ${res.status}`);
    });
  }

  private async post<T>(path: string, body: unknown, onResponse: (res: Response) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return await onResponse(res);
    } finally {
      clearTimeout(timer);
    }
  }
}
