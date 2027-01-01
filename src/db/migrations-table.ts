import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const drizzleMigrations = sqliteTable("__drizzle_migrations", {
  id: integer("id").primaryKey(),
  hash: text("hash").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});
