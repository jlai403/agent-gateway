import { Database } from "bun:sqlite";
import { asc, desc, eq } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { AgentConfig } from "./config";
import { drizzleMigrations } from "./db/migrations-table";
import { agents } from "./db/schema";

export const DEFAULT_DB_PATH = "/app/data/gateway.db";
export const DEFAULT_MIGRATIONS_FOLDER = join(import.meta.dir, "db", "migrations");

export type AgentRecord = {
  id: string;
  config: AgentConfig;
  createdAt: Date;
  updatedAt: Date;
};

type AgentRow = typeof agents.$inferSelect;
type StoreDb = BunSQLiteDatabase<typeof import("./db/schema")>;

function toRecord(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    config: row.config,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class AgentStore {
  constructor(private readonly db: StoreDb) {}

  list(): AgentRecord[] {
    return this.db.select().from(agents).orderBy(asc(agents.id)).all().map(toRecord);
  }

  get(id: string): AgentRecord | undefined {
    const row = this.db.select().from(agents).where(eq(agents.id, id)).get();
    return row ? toRecord(row) : undefined;
  }

  upsert(config: AgentConfig, now: Date = new Date()): AgentRecord {
    const existing = this.get(config.id);
    if (existing) {
      this.db.update(agents).set({ config, updatedAt: now }).where(eq(agents.id, config.id)).run();
      return { ...existing, config, updatedAt: now };
    }
    const row = { id: config.id, config, createdAt: now, updatedAt: now };
    this.db.insert(agents).values(row).run();
    return row;
  }

  upsertMany(configs: AgentConfig[], now: Date = new Date()): AgentRecord[] {
    return this.db.transaction((tx) => {
      const scoped = new AgentStore(tx as unknown as StoreDb);
      return configs.map((config) => scoped.upsert(config, now));
    });
  }

  delete(id: string): boolean {
    if (!this.get(id)) return false;
    this.db.delete(agents).where(eq(agents.id, id)).run();
    return true;
  }
}

export type OpenedAgentStore = {
  store: AgentStore;
  db: StoreDb;
  sqlite: Database;
  path: string;
  close(): void;
};

export type OpenAgentStoreOptions = {
  path?: string;
  migrationsFolder?: string;
};

export function openAgentStore(options: OpenAgentStoreOptions = {}): OpenedAgentStore {
  const path = options.path ?? process.env.GATEWAY_DB ?? DEFAULT_DB_PATH;
  const migrationsFolder = options.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER;
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

  const sqlite = new Database(path);
  try {
    sqlite.exec("PRAGMA journal_mode = WAL");
    sqlite.exec("PRAGMA busy_timeout = 5000");
    const db = drizzle(sqlite, { schema: { agents } });
    const migrations = readMigrationFiles({ migrationsFolder });
    const latest = migrations.reduce((max, migration) => Math.max(max, migration.folderMillis), 0);
    migrate(db, { migrationsFolder });
    if (latest > 0) {
      const applied = db
        .select({ createdAt: drizzleMigrations.createdAt })
        .from(drizzleMigrations)
        .orderBy(desc(drizzleMigrations.createdAt))
        .limit(1)
        .get();
      if (applied && applied.createdAt.getTime() > latest) {
        throw new Error(
          `database schema version ${applied.createdAt.getTime()} is newer than this build (${latest}); refusing to start`,
        );
      }
    }
    return { store: new AgentStore(db), db, sqlite, path, close: () => sqlite.close() };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}
