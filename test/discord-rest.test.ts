import { describe, expect, test } from "bun:test";

import { DiscordRest } from "../src/discord/rest";

const BASE = "http://discord.test/api";
const TOKEN = "bot-token";

function stubFetch(status = 200): { calls: { url: string; init: RequestInit | undefined }[]; fetchImpl: typeof fetch } {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return Response.json({}, { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("DiscordRest", () => {
  test("putApplicationCommands PUTs the command set with bot auth", async () => {
    const { calls, fetchImpl } = stubFetch();
    const rest = new DiscordRest({ token: TOKEN, apiBase: BASE, fetchImpl });

    await rest.putApplicationCommands("app1", [{ name: "prefs", description: "Set prefs" }]);

    expect(calls[0]!.url).toBe(`${BASE}/applications/app1/commands`);
    expect(calls[0]!.init?.method).toBe("PUT");
    expect(calls[0]!.init?.headers).toEqual({
      Authorization: `Bot ${TOKEN}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual([
      { name: "prefs", description: "Set prefs", options: [], type: 1 },
    ]);
  });

  test("followUpInteraction PATCHes @original without bot auth", async () => {
    const { calls, fetchImpl } = stubFetch();
    const rest = new DiscordRest({ token: TOKEN, apiBase: BASE, fetchImpl });

    await rest.followUpInteraction("app1", "interaction-token", { content: "done" });

    expect(calls[0]!.url).toBe(`${BASE}/webhooks/app1/interaction-token/messages/@original`);
    expect(calls[0]!.init?.method).toBe("PATCH");
    expect(calls[0]!.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ content: "done" });
  });

  test("followUpInteraction rejects a non-2xx response", async () => {
    const { fetchImpl } = stubFetch(500);
    const rest = new DiscordRest({ token: TOKEN, apiBase: BASE, fetchImpl });

    await expect(rest.followUpInteraction("app1", "tok", { content: "done" })).rejects.toThrow("discord PATCH");
  });
});
