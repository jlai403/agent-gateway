import { describe, expect, test } from "bun:test";

import type { InboundMessage } from "../src/discord/messages";
import { createLogger } from "../src/log";
import { WorkerClient } from "../src/worker-client";

const WORKER_URL = "http://worker.test";
const TOKEN = "sekrit";

type RecordedCall = { url: string; init: RequestInit | undefined };

function stubFetch(respond: () => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init });
    return await respond();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const mention: InboundMessage = { chatId: "discord:c1", speaker: "Dad", text: "when was the last feed?" };

function newWorker(fetchImpl: typeof fetch): WorkerClient {
  return new WorkerClient({ baseUrl: WORKER_URL, token: TOKEN, fetchImpl });
}

function captureLog(): { log: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  return { log: createLogger("worker-test", { level: "debug", write: (line) => lines.push(line) }), lines };
}

describe("WorkerClient", () => {
  describe("runTurn request", () => {
    test("POSTs <url>/inbound with the bearer token and the inbound body", async () => {
      const { fetchImpl, calls } = stubFetch(() => Response.json({ text: "stub reply" }));

      const result = await newWorker(fetchImpl).runTurn(mention);

      expect(result).toEqual({ text: "stub reply" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(`${WORKER_URL}/inbound`);
      expect(calls[0]!.init?.method).toBe("POST");
      expect(calls[0]!.init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
        chatId: "discord:c1",
        speaker: "Dad",
        text: "when was the last feed?",
      });
    });

    test("a voice-note attachment rides along; no attachment key without one", async () => {
      const { fetchImpl, calls } = stubFetch(() => Response.json({ text: "ok" }));
      const voiceNote: InboundMessage = {
        ...mention,
        attachment: { url: "https://cdn/voice.ogg", contentType: "audio/ogg" },
      };

      await newWorker(fetchImpl).runTurn(voiceNote);
      await newWorker(fetchImpl).runTurn(mention);

      expect(JSON.parse(String(calls[0]!.init?.body)).attachment).toEqual({
        url: "https://cdn/voice.ogg",
        contentType: "audio/ogg",
      });
      expect(JSON.parse(String(calls[1]!.init?.body))).not.toHaveProperty("attachment");
    });
  });

  describe("status branches", () => {
    test("404 marks the worker not ready (retryable)", async () => {
      const { fetchImpl } = stubFetch(() => Response.json({}, { status: 404 }));

      expect(await newWorker(fetchImpl).runTurn(mention)).toEqual({ error: "worker HTTP 404", retryable: true });
    });

    test("502 is retryable as well", async () => {
      const { fetchImpl } = stubFetch(() => Response.json({}, { status: 502 }));

      expect(await newWorker(fetchImpl).runTurn(mention)).toEqual({ error: "worker HTTP 502", retryable: true });
    });

    test("any other non-2xx is a hard failure without a retryable flag", async () => {
      const { fetchImpl } = stubFetch(() => Response.json({}, { status: 500 }));

      const result = await newWorker(fetchImpl).runTurn(mention);

      expect(result.error).toBe("worker HTTP 500");
      expect(result.retryable).toBeUndefined();
    });

    test("a JSON error body is surfaced, not discarded", async () => {
      const { fetchImpl } = stubFetch(() =>
        Response.json({ error: "MCP tools/list failed: HTTP 401" }, { status: 500 }),
      );

      const result = await newWorker(fetchImpl).runTurn(mention);

      expect(result.error).toBe("worker HTTP 500: MCP tools/list failed: HTTP 401");
      expect(result.retryable).toBeUndefined();
    });

    test("a non-JSON body is included and collapsed to one line", async () => {
      const { fetchImpl } = stubFetch(() => new Response("Bad\n  Gateway\n", { status: 503 }));

      expect((await newWorker(fetchImpl).runTurn(mention)).error).toBe("worker HTTP 503: Bad Gateway");
    });

    test("an oversized body is truncated", async () => {
      const { fetchImpl } = stubFetch(() => new Response("x".repeat(500), { status: 500 }));

      const error = (await newWorker(fetchImpl).runTurn(mention)).error ?? "";

      expect(error.startsWith("worker HTTP 500: ")).toBe(true);
      expect(error.endsWith("…")).toBe(true);
      expect(error.length).toBeLessThan(240);
    });

    test("an empty body keeps the bare status", async () => {
      const { fetchImpl } = stubFetch(() => new Response("", { status: 500 }));

      expect((await newWorker(fetchImpl).runTurn(mention)).error).toBe("worker HTTP 500");
    });
  });

  describe("transport failure", () => {
    test("a fetch throw surfaces the error message, not retryable", async () => {
      const { fetchImpl } = stubFetch(() => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      });

      const result = await newWorker(fetchImpl).runTurn(mention);

      expect(result.error).toBe("connect ECONNREFUSED 127.0.0.1:1");
      expect(result.retryable).toBeUndefined();
      expect(result.text).toBeUndefined();
    });
  });

  describe("forwardEvent", () => {
    test("POSTs /discord/events with the dispatch envelope and bearer token", async () => {
      const { fetchImpl, calls } = stubFetch(() => new Response(null, { status: 204 }));

      await newWorker(fetchImpl).forwardEvent("MESSAGE_REACTION_ADD", {
        channel_id: "c1",
        guild_id: "g1",
        user_id: "u1",
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(`${WORKER_URL}/discord/events`);
      expect(calls[0]!.init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
        type: "MESSAGE_REACTION_ADD",
        channelId: "c1",
        guildId: "g1",
        event: { channel_id: "c1", guild_id: "g1", user_id: "u1" },
      });
    });

    test("retries network failures according to retry config", async () => {
      let attempt = 0;
      const calls: string[] = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        attempt += 1;
        if (attempt === 1) throw new Error("ECONNRESET");
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const { log } = captureLog();
      const worker = new WorkerClient({ baseUrl: WORKER_URL, token: TOKEN, fetchImpl, retry: { attempts: 2, backoffMs: 0 }, log });

      await worker.forwardEvent("MESSAGE_REACTION_ADD", { channel_id: "c1" });

      expect(calls).toHaveLength(2);
    });

    test("404 logs consumer not ready and does not retry", async () => {
      const { fetchImpl, calls } = stubFetch(() => new Response("nf", { status: 404 }));
      const { log, lines } = captureLog();
      const worker = new WorkerClient({ baseUrl: WORKER_URL, token: TOKEN, fetchImpl, retry: { attempts: 3, backoffMs: 0 }, log });

      await worker.forwardEvent("MESSAGE_REACTION_ADD", {});

      expect(calls).toHaveLength(1);
      expect(lines.some((line) => line.includes("consumer not ready (404) for MESSAGE_REACTION_ADD"))).toBe(true);
    });
  });

  describe("forwardInteraction", () => {
    test("POSTs /discord/interactions and returns the consumer body", async () => {
      const { fetchImpl, calls } = stubFetch(() => Response.json({ type: 9, data: { title: "Kw" } }));
      const interaction = { type: 3, data: { custom_id: "deal:prefs:kw" } };

      const result = await newWorker(fetchImpl).forwardInteraction(interaction);

      expect(result).toEqual({ type: 9, data: { title: "Kw" } });
      expect(calls[0]!.url).toBe(`${WORKER_URL}/discord/interactions`);
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ type: "INTERACTION", interaction });
    });

    test("a non-2xx response logs and returns null", async () => {
      const { fetchImpl } = stubFetch(() => new Response("boom", { status: 500 }));
      const { log, lines } = captureLog();
      const worker = new WorkerClient({ baseUrl: WORKER_URL, token: TOKEN, fetchImpl, log });

      expect(await worker.forwardInteraction({ type: 2 })).toBeNull();
      expect(lines.some((line) => line.includes("consumer returned 500"))).toBe(true);
    });
  });

  describe("shipLogs", () => {
    test("POSTs the lines batch to /log with the bearer token", async () => {
      const { fetchImpl, calls } = stubFetch(() => Response.json({ accepted: 2 }));

      await newWorker(fetchImpl).shipLogs(['{"msg":"a"}', '{"msg":"b"}']);

      expect(calls[0]!.url).toBe(`${WORKER_URL}/log`);
      expect(calls[0]!.init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ lines: ['{"msg":"a"}', '{"msg":"b"}'] });
    });

    test("a non-2xx response rejects with the status", async () => {
      const { fetchImpl } = stubFetch(() => new Response("nf", { status: 404 }));

      await expect(newWorker(fetchImpl).shipLogs(["1"])).rejects.toThrow("worker HTTP 404");
    });
  });
});
