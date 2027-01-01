# ADR 0002: SQLite control plane and JSON admin API

**Status:** accepted

## Context

In v1 every agent config is a YAML file loaded at boot, and routes are snapshots built at startup. Changing an agent or adding one requires restarting the gateway, which drops every bot connection. The stack already runs one Bun process in one container and needs live agent lifecycle without introducing a separate control-plane service.

## Decision

- SQLite via `bun:sqlite` and Drizzle (`drizzle-orm/bun-sqlite`) is the control-plane source of truth. The `agents` table stores `id` (primary key, immutable), the Zod-validated `config` JSON, `created_at`, and `updated_at`. Generated migrations in `src/db/migrations/` apply at boot; boot refuses a database whose applied migration is newer than the build.
- `GATEWAY_DB` selects the database path (default `/app/data/gateway.db`), with parent directory creation and WAL mode on boot.
- An in-memory `AgentRegistry` keyed by id is the sole owner of runtime start/stop/swap. `PUT` validates and persists synchronously, stops the old runtime (socket close awaited, typing tickers stopped), and starts the new runtime asynchronously while old in-flight turns drain. No new dispatches go to a replaced or removed runtime.
- The internal listener exposes an unauthenticated REST/JSON admin API: `GET /admin/agents`, `GET /admin/agents/:id`, `PUT /admin/agents/:id` (full document upsert), `DELETE /admin/agents/:id`, and `POST /admin/import` (atomic batch upsert). There is no `PATCH`. `GET /admin/openapi.json` publishes the contract.
- Config files are only an import input. `bun run import <path>` reads YAML or JSON files and POSTs the batch to the admin API; no external process writes SQLite. `scripts/provision.ts` reads agents from `GET /admin/agents`.
- The single-file `GATEWAY_CONFIG` runtime mode is removed. The gateway always boots the multi-agent SQLite path; `GATEWAY_CONFIG` is only an import path fallback.
- Startup logs a loud warning while `/admin/*` is unauthenticated.

## Consequences

- Adding, updating, or deleting one agent changes only that agent's bot connection; other sockets stay up.
- `/health`, per-agent worker routes, and public interactions routing resolve the live registry per request.
- Writes are rejected with no database change and the old runtime intact on invalid schema, missing referenced env vars, duplicate bot tokens, or colliding `interactions.host` + `path`. Runtime failures after acceptance (bad token, socket backoff) never roll back a write and show in health.
- Restarting with the same database restores all persisted agents and re-identifies every bot.
- The internal listener remains unpublished; admin auth is deferred to Pocket ID. Until then the admin route has no authentication.
- Backup is SQLite-native (`sqlite3 .backup` or stop-and-copy); continuous replication such as Litestream is out of scope.
