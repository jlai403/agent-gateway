# Agent Gateway architecture

`agent-gateway` is the shared Discord transport for every agent. One Bun process in one container hosts one Discord bot connection per agent and exposes a per-agent HTTP seam to transport-agnostic workers.

- Design decision: [ADR 0001](adr/0001-multi-agent-gateway.md)
- Vocabulary: [GLOSSARY](../GLOSSARY.md)
- Deployment source of truth: `proxmox-scripts` (`lxc-alpine-docker/stacks/agent-gateway/`)

## Network topology

```mermaid
flowchart TB
  subgraph Surfaces["Surfaces"]
    Discord["Discord<br/>current"]
    Future["Other surfaces — future<br/>Slack · WhatsApp · Web/API"]
  end

  subgraph Net["Docker network: agents"]
    GW["agent-gateway<br/>internal :8090 · public :8091"]
    Whisper["whisper :9000"]
    subgraph Workers["Agent workers"]
      Chase["agent-chase :8080"]
      Watson["agent-watson :8080"]
      Nanny["hucklenanny :8080"]
    end
  end

  Discord <-->|"WSS + REST + interactions"| GW
  Future -.->|"future adapters"| GW
  GW -->|"STT"| Whisper
  GW <-->|"seam"| Chase
  GW <-->|"seam"| Watson
  GW <-->|"seam"| Nanny
  Whisper ~~~ Chase
  Whisper ~~~ Watson
  Whisper ~~~ Nanny

  classDef future stroke-dasharray: 5 5;
  class Future future;
```

Discord is the only implemented surface today; the dashed box marks future transport adapters behind the gateway. All containers write JSON logs to stdout. Docker's `logs.central` label ships them to VictoriaLogs; the gateway can also ship its lines to a worker's `POST /log` endpoint. The worker stacks join the external `agents` network so they can reach `agent-gateway` and the shared Whisper service by container DNS name.

### Ports and networks

| Component | Listener | Host published | Network | Callers |
|---|---|---|---|---|
| `agent-gateway` | `INTERNAL_PORT` (8090) | no | `agents` | workers (seam), admin API/import/provisioning, container healthcheck |
| `agent-gateway` | `PUBLIC_PORT` (8091) | yes | `agents` | Cloudflare tunnel -> Discord interactions |
| `whisper` | 9000 | no | `agents` | `agent-gateway` STT |
| `agent-chase` | 8080 | no | stack default, `agents` | gateway seam; dashboard |
| `agent-chase-dashboard` | 4321 | 8081 | stack default | operator browser via Caddy |
| `agent-watson` | 8080 | no | `agents` | gateway seam |
| `hucklenanny` | 8080 | no | stack default, `agents` | gateway seam; sidecars |
| `hucklenanny-mcp` | 8085 | no | stack default | `hucklenanny` |
| `medical-mcp` | 8086 | no | stack default | `hucklenanny` |

The internal listener is never published. It also serves `/admin/*`, which is unauthenticated until Pocket ID auth lands and logs a loud startup warning. `GET /admin/openapi.json` publishes the admin contract. The public listener serves signed Discord interactions only; every other host or path returns 404.

## Runtime design

```mermaid
flowchart LR
  Discord["Discord"]
  Gateway["agent-gateway<br/>transport · STT · typing · interactions"]
  Worker["worker<br/>chase · watson · hucklenanny"]
  Owned["worker-owned<br/>state · models · sidecars"]

  Discord <-->|"WSS + REST + signed interactions"| Gateway
  Gateway <-->|"HTTP seam · per-agent token"| Worker
  Worker --> Owned
```

### Boot, store, and isolation

- Agent configs live in SQLite (`GATEWAY_DB`, default `/app/data/gateway.db`, parent directory created on boot, WAL mode). The `agents` table stores `id`, the Zod-validated `config` JSON, `created_at`, and `updated_at`; ids are immutable. Drizzle-generated migrations in `src/db/migrations/` apply on boot, and boot fails if the database has a newer applied migration than the build.
- The gateway always boots the multi-agent SQLite path and starts two Hono listeners: internal on `INTERNAL_PORT` (default 8090, with `PORT` as a fallback) and public on `PUBLIC_PORT` (default 8091). Single-file `GATEWAY_CONFIG` mode is removed; `GATEWAY_CONFIG` is only an import path fallback.
- Boot fails before serving on invalid stored config, missing referenced env vars, duplicate Discord bot tokens, interactions host/path collisions, interactions enabled without `applicationIdEnv` / `publicKeyEnv` / `host`, or a newer database version.
- `AgentRegistry` is the sole owner of runtime start/stop/swap, keyed by id. `/health`, per-agent worker routes, and public interactions routing resolve the live registry per request.
- `PUT /admin/agents/:id` validates and persists synchronously, disables and stops the old runtime (socket close awaited, typing tickers stopped), then starts the new runtime asynchronously. Old in-flight turns drain; no new dispatches go to a replaced or removed runtime. `startAgent` is cancellable so a removed or replaced agent mid-start cannot open a stale socket.
- `DELETE /admin/agents/:id` stops the socket and tickers, removes routes/interactions, and deletes the row. `POST /admin/import` validates the whole batch against existing rows and conflicts, persists all rows in one transaction, then applies through the registry.
- Each agent starts independently from its `AgentRuntime`: wait for `GET /users/@me`, sync commands when interactions are enabled, then open its Discord socket. Health reports `connecting`, `backoff`, or `ready`; runtime failures after an accepted write never roll it back, and one agent's startup error is logged without stopping the others.
- A bot token is tied to one agent and one WebSocket. Two agents cannot share a token.

### Discord connection

`DiscordGateway` identifies with the agent's configured intents, sends heartbeats at the interval advertised by Discord, and reconnects with exponential backoff from 1s up to 30s. Reconnects issue a fresh IDENTIFY; there is no RESUME or replay buffer. `socketState` (`stopped`, `connecting`, `ready`, `backoff`) is exposed through health.

Every dispatch that is selected by `events.forward` goes to the agent's inbound handler:

- `inbound.payload: chat` — only `MESSAGE_CREATE` produces a turn. Messages are filtered, optionally transcribed, and sent to the worker's `/inbound` endpoint.
- `inbound.payload: event` — the raw dispatch is wrapped as `{ type, channelId, guildId, event }` and forwarded to the worker's `/discord/events`.

### Discord REST and typing

`DiscordRest` centralizes bot-token REST calls for the agent. It tracks `X-RateLimit-*` bucket reset times per method and route shape, honours `retry_after` on 429, and retries 429 up to four attempts. Other non-2xx responses become errors to the caller.

Chat turns start a typing ticker for the channel before work begins and stop it when the turn finishes. `typing.intervalMs` controls the retry interval (default 8000ms), and the ticker fires immediately. Workers can also call `/typing`, or use `/work` and `/done` to hold a refcounted ticker per channel without waiting for HTTP turn handling.

### Speech-to-text

When `message.audio.mode: transcribe`, voice notes are exempt from the mention filter and are transcribed at the edge. The gateway fetches the signed Discord CDN attachment itself, posts it as multipart `audio_file` to `{STT_ENDPOINT}/asr?output=txt&task=transcribe`, and prefixes the transcript with `message.audio.prefix` (default `[voice note] `). Only text crosses the seam; media never reaches the worker.

If transcription fails or STT is not configured while an audio attachment is present, the gateway posts a fixed failure message to the channel and does not call the worker.

## Configuration

| Area | Fields | Runtime effect |
|---|---|---|
| Identity and Discord | `id`, `discord.tokenEnv`, `discord.applicationIdEnv`, `discord.publicKeyEnv`, `discord.intents` | Agent route id, bot token, command sync/interactions credentials, Discord intents |
| Event selection | `events.forward` | Dispatch types eligible for forwarding; in chat mode only `MESSAGE_CREATE` starts a turn |
| Message policy | `message.requireMention`, `message.ignoreBots`, `message.audio` | Mention and bot filters, voice-note exemption, edge transcription |
| Worker seam | `inbound.url`, `inbound.authEnv`, `inbound.payload`, `inbound.timeoutMs`, `inbound.retry` | Worker base URL, shared bearer token, `chat` vs `event` mode, timeout and transport retry settings |
| Interactions | `interactions.enabled`, `interactions.host`, `interactions.path`, `interactions.prefix`, `interactions.defer`, `interactions.deferWindowMs` | Public route, custom-id namespace, ACK vs verbatim response behavior |
| Commands | `commands` | Slash command set synced at startup and by provisioning |
| Presence and typing | `presence`, `typing.enabled`, `typing.intervalMs` | Bot presence and chat-turn typing ticker |
| Logging | `logging.level`, `logging.ship` | Log threshold and optional shipping to the worker `/log` route |

`events.channels` and `interactions.url` are accepted by the config schema but are not applied by the current runtime.

Config changes take effect live through the admin API: writes are rejected with no database change and the old runtime intact on schema-invalid config, missing referenced env var, duplicate bot token, or colliding `interactions.host` + path. Persisted agents are restored on restart.

## Worker seam

All agent routes live under `/agents/<id>` on the internal listener and require `Authorization: Bearer <token>`, where the token is the agent's `inbound.authEnv` value. The same token authenticates gateway -> worker calls. Health is scoped per agent; the aggregate `/health` route reports socket and version state for every agent.

### Gateway -> worker

`inbound.url` is a base URL. The gateway appends the route path.

| Route | Body | Response / behavior |
|---|---|---|
| `POST /inbound` | `{ chatId, speaker, text }` | Chat turn; `{ text? }` on success, or `{ error, retryable? }` |
| `POST /discord/events` | `{ type, channelId, guildId, event }` | Raw event forwarding; no response body used |
| `POST /discord/interactions` | `{ type: "INTERACTION", interaction }` | Discord interaction response object |
| `POST /log` | `{ lines }` | Batched gateway log lines when `logging.ship` is enabled |

Chat responses: a non-empty `text` is posted to the channel; a non-retryable `error` is posted as `Something went wrong: <detail>`; a retryable error (404/502 or timeout) is logged without posting; an empty response is logged as a warning. Detail is extracted from an `error` or `message` JSON field and truncated. Interaction forwarding logs non-2xx responses and treats them as no response. `inbound.retry` currently applies to event-forwarding transport failures; chat turns and interactions make one attempt.

### Worker -> gateway

`GATEWAY_URL` is the base URL including the agent namespace, for example `http://agent-gateway:8090/agents/chase`.

| Route | Body | Response / behavior |
|---|---|---|
| `GET /health` | — | Agent socket, intents, STT, worker URL, bot id |
| `POST /send` | `{ chatId, body }` | Posts a Discord message; returns `{ sent: true, messageId }` |
| `PATCH /messages/:channelId/:messageId` | `{ content?, components? }` | Edits a message |
| `POST /react` | `{ channelId, messageId, emoji }` | Adds a reaction |
| `POST /typing` | `{ channelId }` | Fires one typing indicator |
| `POST /work` | `{ channelId, requestId }` | Starts or joins a refcounted typing ticker |
| `POST /done` | `{ requestId, channelId? }` | Releases a typing ticker; channel id is optional because the request id is tracked |

`chatId` is opaque to the gateway's worker contract (`discord:<channelId>` in chat mode). Workers treat it as an identifier, never as a parsed channel reference.

## Flows

### One chat turn

```mermaid
sequenceDiagram
  participant D as Discord
  participant G as Gateway
  participant W as Worker

  D->>G: message or voice note
  G->>G: filter · transcribe · typing
  G->>W: { chatId, speaker, text }
  W-->>G: { text }
  G->>D: reply
```

Filter decisions are logged with the drop reason (`malformed`, `bot-author`, `no-mention`). Bot-authored messages are dropped by default; mention-only mode drops text messages that do not mention the bot, while voice notes pass when audio handling is enabled.

### One interaction

The public listener receives `POST` requests on port 8091. It matches the lowercased `Host` header and exact path against each agent's `interactions.host` and `interactions.path`; unmatched requests return 404, and matched non-POST requests return 405.

1. Verify the Ed25519 signature over `timestamp + raw body`; reject timestamps older than 5 minutes and requests without a signature.
2. Answer type 1 PING with `{ type: 1 }`.
3. Reject a `custom_id` outside the agent prefix with an ephemeral "Unknown command."
4. With `defer` disabled, return the worker response verbatim, or "No response."
5. With `defer` enabled, race the worker against `deferWindowMs` (max 2500ms). Type 8 (autocomplete) and type 9 (modal submit) responses that arrive in time return verbatim; otherwise reply with type 5 (or type 6 for components) and PATCH `@original` when the worker response arrives.

Verification uses the raw request bytes, not re-serialized JSON.

## Registration, provisioning, and deploy

Registration is adding, updating, or deleting an agent route through the admin API (`GET /admin/agents`, `GET /admin/agents/:id`, `PUT /admin/agents/:id`, `DELETE /admin/agents/:id`, `POST /admin/import`), persisted in SQLite. There is no `PATCH`; the OpenAPI contract is published at `GET /admin/openapi.json`. Config files are only an import source: `bun run import <path>` reads YAML or JSON files and POSTs the batch to the admin API from inside the gateway container, so no external process writes SQLite. Secrets stay in the gateway stack environment and are referenced by env name.

Discord provisioning is separate and runs through `bun run provision`:

- `check` — reads agents from `GET /admin/agents` (`GATEWAY_ADMIN_URL`, default `http://127.0.0.1:8090`), validates the bot token, reads the application and remote commands, and exits non-zero on command drift.
- `apply [--dry-run]` — sets the interactions endpoint URL when interactions are enabled and upserts the configured command set.
- `invite` — prints the OAuth2 invite URL using the configured application id.

The gateway also syncs configured commands at agent startup when interactions are enabled; failures are logged as warnings. Config templates live in `proxmox-scripts` under `lxc-alpine-docker/stacks/agent-gateway/config/` and are imported once into the mounted data directory (`/app/data`). Database backup is `sqlite3 .backup` or stop-and-copy.

## Operational invariants

- The gateway is agent-agnostic: no agent names or domain logic live in gateway code; behavior comes from per-agent config.
- One Discord application/bot per agent, one socket per token, immutable agent IDs.
- The internal listener is never published; `/admin/*` is internal-only and unauthenticated until Pocket ID auth lands. The public listener answers interactions only.
- Secrets are referenced by env name, never stored in config, database, or logs. The logger redacts values whose env names end in `DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `GATEWAY_TOKEN`, or `STT_API_KEY`.
- The gateway persists agent configs in SQLite, not messages. A restart restores agents from the database and re-identifies every bot; there is no unbounded message buffer or replay queue.
- Per-agent runtime failures are isolated. Invalid stored config or a newer database fails boot; socket and worker failures stay within their agent and show in health.
- Logs go to stdout as one JSON object per line with the agent in the logger scope. Worker log shipping is best-effort, so stdout remains the floor.
