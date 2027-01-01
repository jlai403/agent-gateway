# Agent Gateway — AGENTS.md

Multi-agent Discord transport gateway. Architecture: `docs/architecture.md`. Design decisions: `docs/adr/0001-multi-agent-gateway.md`. Vocabulary: `GLOSSARY.md`.

## Invariants

- Agent-agnostic: no domain knowledge, no agent names in code. All agent behaviour lives in per-agent config.
- One Bun process in one container hosts all bot connections; one Discord WebSocket per bot token.
- One Discord application/bot per agent.
- One config YAML per agent in a config directory; IDs are immutable lowercase DNS-safe strings.
- Boot fails on invalid config, missing env vars, duplicate agent IDs, duplicate bot tokens, or interactions without a host.
- Runtime failures are isolated per agent; one bad token or socket does not stop other agents.
- Secrets are referenced by env name, never stored in config. Env names are agent-prefixed.
- Each agent has its own `GATEWAY_TOKEN`; worker routes are `/agents/<id>/*` and authenticated with that token.
- Internal listener (`:8090`) is never published. Public listener (`:8091`) serves interactions only; unknown host/path is 404.
- Interactions: Ed25519 over raw bytes, defer within 3s, PATCH `@original` for the follow-up.
- Logs go to stdout for central VictoriaLogs, with the agent ID in the logger scope.
- One socket per token. Never run two containers on the same bot token.

## Conventions

- Bun + TypeScript, ESM, `moduleResolution: Bundler`.
- Co-located `*.test.ts`. Tests must be env-free except the e2e/compat black-box tests.
- `bun run typecheck` and `bun test` before commit.
