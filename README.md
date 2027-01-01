# Agent Gateway

Multi-agent Discord transport gateway. One Bun process hosts every agent's Discord bot connection and routes each agent to its own worker stack over the shared `agents` Docker network.

Architecture: [`docs/architecture.md`](docs/architecture.md) — network topology, runtime design, worker seam, and failure policies. Design decisions: [ADR 0001](docs/adr/0001-multi-agent-gateway.md), [ADR 0002](docs/adr/0002-sqlite-admin-api.md).

## Run

```sh
GATEWAY_DB=/app/data/gateway.db bun run src/index.ts
```

The gateway always runs the multi-agent SQLite path. Agent configs are stored in `GATEWAY_DB` (default `/app/data/gateway.db`, parent directory created on boot, WAL mode), and Drizzle migrations apply on boot. An empty database starts clean and serves `/admin/*`.

Import existing YAML or JSON config files through the admin API (run inside the gateway container):

```sh
GATEWAY_ADMIN_URL=http://127.0.0.1:8090 bun run import ./config
```

`GATEWAY_CONFIG` is only an import path fallback; it is not read on gateway boot.

## Ports

- `INTERNAL_PORT` (default `8090`): internal API, health, `/admin/*`, and `/agents/<id>/*` worker routes. Not published.
- `PUBLIC_PORT` (default `8091`): public interactions listener only, routed by `Host` + `interactions.path`.

## Routes

- `GET /health` — aggregate version, sha, and per-agent status resolved from the live registry.
- `GET /agents/<id>/health` — that agent's socket/version/STT/worker status (agent bearer token).
- `POST /agents/<id>/send`, `PATCH /agents/<id>/messages/:c/:m`, `POST /agents/<id>/react`, `/typing`, `/work`, `/done`.
- Admin API (internal listener, unauthenticated until Pocket ID auth): `GET /admin/agents`, `GET /admin/agents/<id>`, `PUT /admin/agents/<id>`, `DELETE /admin/agents/<id>`, `POST /admin/import`. No `PATCH`.
- `GET /admin/openapi.json` — published OpenAPI description of the admin contract.
- Public listener: signed Discord interactions for agents with interactions enabled, routed by `Host` + `interactions.path` (for example `POST https://agent-gateway.jlai.ca/chase/interactions`).

## Scripts

- `bun test` — full suite
- `bun run typecheck` — `tsc --noEmit`
- `bun run import <path>` — batch upsert YAML/JSON config files through `POST /admin/import`
- `bun run provision check|apply [--dry-run]|invite [--agent <id>]` — Discord provisioning reading agents from `GET /admin/agents` (`GATEWAY_ADMIN_URL`, default `http://127.0.0.1:8090`)
- `bun run db:generate` — generate a Drizzle migration after editing `src/db/schema.ts`

## Config and persistence

Agent configs are Zod-validated documents stored in SQLite; secrets are referenced by env name, never stored in config or the database. Invalid config, missing referenced env vars, duplicate bot tokens, and interactions `host` + `path` collisions are rejected without changing state. Runtime failures after acceptance stay in health and never roll back a write.

Backup the database with `sqlite3 /app/data/gateway.db .backup '<path>'` or stop the gateway and copy the data directory. Deployed config templates live in `proxmox-scripts/lxc-alpine-docker/stacks/agent-gateway/config/`; test fixtures live in `test/fixtures/`.
