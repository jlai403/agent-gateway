# Agent Gateway — AGENTS.md

Multi-agent Discord transport gateway. Architecture: `docs/architecture.md`. Design decisions: `docs/adr/0001-multi-agent-gateway.md`, `docs/adr/0002-sqlite-admin-api.md`. Vocabulary: `GLOSSARY.md`.

## Invariants

- Agent-agnostic: no domain knowledge, no agent names in code. All agent behaviour lives in per-agent config.
- One Bun process in one container hosts all bot connections; one Discord WebSocket per bot token.
- One Discord application/bot per agent.
- Agent configs live in SQLite (`GATEWAY_DB`, default `/app/data/gateway.db`); YAML/JSON files enter only through `bun run import` and the admin API. IDs are immutable lowercase DNS-safe strings.
- Boot fails on invalid stored config, missing env vars, duplicate bot tokens, interactions host/path collisions, or a database newer than the build.
- Runtime failures are isolated per agent; one bad token or socket does not stop other agents.
- Secrets are referenced by env name, never stored in config or the database. Env names are agent-prefixed.
- Each agent has its own `GATEWAY_TOKEN`; worker routes are `/agents/<id>/*` and authenticated with that token.
- Internal listener (`:8090`) is never published; `/admin/*` is internal-only and unauthenticated until Pocket ID auth lands. Public listener (`:8091`) serves interactions only; unknown host/path is 404.
- Interactions: Ed25519 over raw bytes, defer within 3s, PATCH `@original` for the follow-up.
- Logs go to stdout for central VictoriaLogs, with the agent ID in the logger scope.
- One socket per token. Never run two containers on the same bot token.

## Conventions

- Bun + TypeScript, ESM, `moduleResolution: Bundler`.
- Co-located `*.test.ts`. Tests must be env-free except the e2e/compat black-box tests.
- SQLite via Drizzle: schema in `src/db/schema.ts`, generated migrations in `src/db/migrations/`, no hand-written SQL in application code.
- `bun run typecheck` and `bun test` before commit.
