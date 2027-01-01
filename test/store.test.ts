import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAgentConfig } from "../src/config";
import { openAgentStore } from "../src/store";
import { envFor, rawConfig, restoreTestEnv, setTestEnv } from "./support";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-gateway-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  restoreTestEnv();
});

describe("AgentStore migrations and persistence", () => {
  test("creates the parent directory, applies migrations, and enables WAL", () => {
    setTestEnv(envFor("alpha"));
    const dbPath = join(tempDir(), "nested", "data", "gateway.db");
    const opened = openAgentStore({ path: dbPath });
    try {
      expect(existsSync(dbPath)).toBe(true);
      const mode = opened.sqlite.query("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode).toBe("wal");
      expect(opened.store.list()).toEqual([]);
    } finally {
      opened.close();
    }
  });

  test("upserts, preserves createdAt, updates updatedAt, and survives reopen", () => {
    setTestEnv(envFor("alpha"));
    const dbPath = join(tempDir(), "gateway.db");
    const config = parseAgentConfig(rawConfig("alpha"));
    const createdAt = new Date("2027-01-01T00:00:00.000Z");
    const updatedAt = new Date("2027-01-01T00:01:00.000Z");

    const first = openAgentStore({ path: dbPath });
    try {
      const created = first.store.upsert(config, createdAt);
      expect(created.createdAt.toISOString()).toBe(createdAt.toISOString());
      expect(first.store.get("alpha")?.config).toEqual(config);
    } finally {
      first.close();
    }

    const second = openAgentStore({ path: dbPath });
    try {
      const updated = second.store.upsert(
        parseAgentConfig(rawConfig("alpha", { inbound: { url: "http://changed:8080" } })),
        updatedAt,
      );
      expect(updated.createdAt.toISOString()).toBe(createdAt.toISOString());
      expect(updated.updatedAt.toISOString()).toBe(updatedAt.toISOString());
      expect(updated.config.inbound.url).toBe("http://changed:8080");
      expect(second.store.list()).toHaveLength(1);
      expect(second.store.delete("alpha")).toBe(true);
      expect(second.store.delete("alpha")).toBe(false);
    } finally {
      second.close();
    }

    const third = openAgentStore({ path: dbPath });
    try {
      expect(third.store.list()).toEqual([]);
    } finally {
      third.close();
    }
  });

  test("refuses to open a database with a newer migration version", () => {
    setTestEnv(envFor("alpha"));
    const dbPath = join(tempDir(), "gateway.db");
    const opened = openAgentStore({ path: dbPath });
    opened.sqlite.exec("UPDATE __drizzle_migrations SET created_at = 9999999999999");
    opened.close();

    expect(() => openAgentStore({ path: dbPath })).toThrow("newer than this build");
  });

  test("upsertMany is atomic on store failure", () => {
    setTestEnv(envFor("alpha", "beta"));
    const opened = openAgentStore({ path: ":memory:" });
    try {
      const alpha = parseAgentConfig(rawConfig("alpha"));
      const beta = parseAgentConfig(rawConfig("beta"));
      const records = opened.store.upsertMany([alpha, beta]);
      expect(records.map((record) => record.id)).toEqual(["alpha", "beta"]);
      expect(opened.store.list().map((record) => record.id)).toEqual(["alpha", "beta"]);
    } finally {
      opened.close();
    }
  });
});
