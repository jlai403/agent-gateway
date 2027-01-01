# Agent Gateway

Multi-agent Discord transport gateway. One Bun process hosts every agent's Discord bot connection and routes each agent to its own worker stack over the shared `agents` Docker network.

Architecture: [`docs/architecture.md`](docs/architecture.md) — network topology, runtime design, worker seam, and failure policies.

## Run

```sh
GATEWAY_CONFIG=./config bun run src/index.ts
```

`GATEWAY_CONFIG` points to a directory of per-agent YAML files. Each file has an immutable `id` and references secrets by env-var name. A single file path still works for local single-agent runs.

## Ports

- `INTERNAL_PORT` (default `8090`): internal API, health, and `/agents/<id>/*` worker routes. Not published.
- `PUBLIC_PORT` (default `8091`): public interactions listener only, routed by `Host` + `interactions.path`.

## Routes

- `GET /health` — aggregate version, sha, and per-agent health.
- `GET /agents/<id>/health` — that agent's socket/version/STT/worker status (agent bearer token).
- `POST /agents/<id>/send`, `PATCH /agents/<id>/messages/:c/:m`, `POST /agents/<id>/react`, `/typing`, `/work`, `/done`.
- Public listener: signed Discord interactions for agents with interactions enabled, routed by `Host` + `interactions.path` (for example `POST https://agent-gateway.jlai.ca/chase/interactions`).

## Scripts

- `bun test` — full suite
- `bun run typecheck` — `tsc --noEmit`
- `bun run provision check|apply [--dry-run]|invite [--agent <id>]` — Discord provisioning per agent

## Config

Deployed configs live in `proxmox-scripts/lxc-alpine-docker/stacks/agent-gateway/config/`. Test fixtures live in `test/fixtures/`. Secrets are referenced by env name, never stored in config.
