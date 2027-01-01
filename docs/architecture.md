# Agent Gateway architecture

`agent-gateway` is the shared Discord transport for every agent. One Bun process in one container hosts one Discord bot connection per agent and exposes a per-agent HTTP seam to transport-agnostic workers.

- Design decision: [ADR 0001](adr/0001-multi-agent-gateway.md)
- Vocabulary: [GLOSSARY](../GLOSSARY.md)
- Deployment source of truth: `proxmox-scripts` (`lxc-alpine-docker/stacks/agent-gateway/`)

## Network topology

```mermaid
flowchart TB
  subgraph EXT["External"]
    DISCORD["Discord<br/>Gateway WSS + REST API"]
    CDN["Discord CDN<br/>signed audio URLs"]
    CF["Cloudflare tunnel<br/>agent-gateway.jlai.ca"]
    KEV["Kev-4B llama-server<br/>192.168.20.15:11435"]
    JEV["Jev API<br/>optional shadow"]
    LLM["LLM endpoint<br/>OpenAI-compatible"]
    HBC["Huckleberry cloud"]
    BROWSER["Operator browser"]
  end

  subgraph LXC["alpine-docker LXC"]
    subgraph GWSTACK["stack: agent-gateway"]
      GW["agent-gateway<br/>internal :8090 (not published)<br/>public :8091"]
      WHISPER["whisper<br/>:9000"]
    end

    AGENTS{{"Docker network: agents"}}

    subgraph CHASESTACK["stack: agent-chase"]
      CHASE["agent-chase<br/>:8080"]
      CHASEDASH["agent-chase-dashboard<br/>:4321 / host :8081"]
      CHASEDB[("chase-data<br/>SQLite")]
    end

    subgraph WATSONSTACK["stack: agent-watson"]
      WATSON["agent-watson<br/>:8080"]
      WATSONDATA[("watson-data<br/>JSONL")]
    end

    subgraph HUCKSTACK["stack: hucklenanny"]
      HUCK["hucklenanny<br/>:8080"]
      HUCKDATA[("hucklenanny-data<br/>SQLite")]
      HMCP["hucklenanny-mcp<br/>:8085"]
      MMCP["medical-mcp<br/>:8086"]
    end
  end

  DISCORD <-->|"WSS bot connections + Bot REST"| GW
  DISCORD -->|"signed interactions"| CF
  CF -->|"HTTPS -> host :8091"| GW
  GW -->|"GET signed audio attachment"| CDN
  GW -->|"POST /asr"| WHISPER

  GW <-->|"HTTP :8090 /agents/{id}/*<br/>per-agent Bearer token"| CHASE
  GW <--> WATSON
  GW <--> HUCK

  GW --- AGENTS
  CHASE --- AGENTS
  WATSON --- AGENTS
  HUCK --- AGENTS

  CHASE --> CHASEDB
  WATSON --> WATSONDATA
  HUCK --> HUCKDATA
  HUCK -->|"MCP :8085"| HMCP
  HUCK -->|"MCP :8086"| MMCP
  BROWSER -->|"chase.ts.jlai.ca -> :8081"| CHASEDASH
  CHASEDASH -->|"CHASE_API_URL"| CHASE

  CHASE -->|"POST /v1/systemone"| KEV
  WATSON -->|"POST /v1/systemone"| KEV
  CHASE -.->|"shadow sampling"| JEV
  WATSON -.->|"optional second opinion"| JEV
  HUCK -->|"chat completions"| LLM
  HMCP -->|"HTTPS"| HBC
```

All containers write JSON logs to stdout. Docker's `logs.central` label ships them to VictoriaLogs; the gateway can also ship its lines to a worker's `POST /log` endpoint. The worker stacks join the external `agents` network so they can reach `agent-gateway` and the shared Whisper service by container DNS name.

### Ports and networks

| Component | Listener | Host published | Network | Callers |
|---|---|---|---|---|
| `agent-gateway` | `INTERNAL_PORT` (8090) | no | `agents` | workers (seam), container healthcheck |
| `agent-gateway` | `PUBLIC_PORT` (8091) | yes | `agents` | Cloudflare tunnel -> Discord interactions |
| `whisper` | 9000 | no | `agents` | `agent-gateway` STT |
| `agent-chase` | 8080 | no | stack default, `agents` | gateway seam; dashboard |
| `agent-chase-dashboard` | 4321 | 8081 | stack default | operator browser via Caddy |
| `agent-watson` | 8080 | no | `agents` | gateway seam |
| `hucklenanny` | 8080 | no | stack default, `agents` | gateway seam; sidecars |
| `hucklenanny-mcp` | 8085 | no | stack default | `hucklenanny` |
| `medical-mcp` | 8086 | no | stack default | `hucklenanny` |

The internal listener is never published. The public listener serves signed Discord interactions only; every other host or path returns 404.

## Runtime design

```mermaid
flowchart LR
  subgraph EXT["External"]
    D["Discord"]
    W["Worker"]
    STT["whisper :9000"]
    CDN["Discord CDN"]
  end

  subgraph GW["agent-gateway — one Bun process"]
    CFG["GATEWAY_CONFIG YAML<br/>validate + env refs"] --> RT["AgentRuntime per agent id"]

    subgraph RUNTIME["per-agent runtime"]
      direction TB
      SOCK["DiscordGateway<br/>one WS per bot token"]
      CLS["chat pipeline<br/>classify -> STT -> typing"]
      WC["WorkerClient"]
      IH["interaction handler<br/>Ed25519 + defer logic"]
      REST["DiscordRest<br/>rate-limit handling"]
      LOG["scoped logger<br/>JSON stdout + shipper"]
    end

    INTERNAL["internal Hono :8090<br/>/health + /agents/{id}/*"]
    PUBLIC["public Hono :8091<br/>Host + interactions.path"]
  end

  CFG --> RUNTIME
  D <-->|"WSS"| SOCK
  SOCK -->|"payload=chat"| CLS
  SOCK -->|"payload=event"| WC
  CLS -->|"audio"| STT
  CLS -->|"text"| WC
  CLS -->|"GET attachment"| CDN
  CLS -->|"reply / typing"| REST
  REST <-->|"Bot REST"| D
  WC -->|"gateway -> worker<br/>/inbound, /discord/events,<br/>/discord/interactions, /log"| W
  W -->|"worker -> gateway<br/>/agents/{id}/* Bearer"| INTERNAL
  INTERNAL --> REST
  D -->|"signed POST"| PUBLIC
  PUBLIC --> IH
  IH -->|"forwardInteraction"| WC
  IH -->|"defer + PATCH @original"| REST
  LOG -.->|"optional POST /log"| W
```

### Boot and isolation

- `GATEWAY_CONFIG` normally points to a directory of per-agent YAML files. Every `*.yaml` / `*.yml` file is loaded, parsed strictly with Zod, and must carry an immutable lowercase DNS-safe `id`. A single file path still works for local single-agent runs.
- Boot fails before serving on invalid config, missing referenced env vars, duplicate agent IDs, duplicate Discord bot tokens, or interactions enabled without `applicationIdEnv` / `publicKeyEnv`. In directory mode, interactions also require `interactions.host`.
- Directory mode starts two Hono listeners: internal on `INTERNAL_PORT` (default 8090, with `PORT` as a fallback) and public on `PUBLIC_PORT` (default 8091). Single-file mode serves one app on `PORT` (default 8090) and authenticates app routes with `GATEWAY_TOKEN`; it is intended for local single-agent runs.
- Each agent starts independently from its `AgentRuntime`: wait for `GET /users/@me`, sync commands when interactions are enabled, then open its Discord socket. One agent's startup error is logged without stopping the others.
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

Config changes take effect on restart in this version.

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
  autonumber
  participant D as Discord
  participant G as agent-gateway
  participant W as Worker
  participant S as Whisper

  D->>G: MESSAGE_CREATE over WSS
  G->>G: check events.forward
  G->>G: classify bot / mention / audio rules
  G->>D: POST /typing, then every typing.intervalMs
  alt audio attachment and transcribe mode
    G->>D: GET signed audio URL
    G->>S: POST /asr
    S-->>G: transcript
  end
  G->>W: POST /inbound { chatId, speaker, text }
  alt text response
    W-->>G: { text }
    G->>D: POST /channels/:id/messages
  else retryable error
    W-->>G: { error, retryable: true }
    G->>G: log warning, post nothing
  else non-retryable error
    W-->>G: { error }
    G->>D: post "Something went wrong: ..."
  end
  G->>G: stop typing ticker
```

Filter decisions are logged with the drop reason (`malformed`, `bot-author`, `no-mention`). Bot-authored messages are dropped by default; mention-only mode drops text messages that do not mention the bot, while voice notes pass when audio handling is enabled.

### One interaction

The public listener receives `POST` requests on port 8091. It matches the lowercased `Host` header and exact path against each agent's `interactions.host` and `interactions.path`; unmatched requests return 404, and matched non-POST requests return 405.

```mermaid
sequenceDiagram
  autonumber
  participant D as Discord
  participant P as Public listener :8091
  participant I as Interaction handler
  participant W as Worker
  participant R as Discord REST

  D->>P: signed interaction request
  P->>I: raw request (matched Host + path)
  I->>I: verify Ed25519 over timestamp + raw body, max age 5 minutes
  alt type 1 PING
    I-->>D: { type: 1 }
  else custom_id outside prefix
    I-->>D: ephemeral "Unknown command."
  else defer disabled
    I->>W: POST /discord/interactions
    W-->>I: response
    I-->>D: worker response, or "No response."
  else defer enabled
    I->>W: POST /discord/interactions
    alt worker returns type 8 or 9 within deferWindowMs
      W-->>I: response
      I-->>D: response verbatim
    else other response or window expires
      I-->>D: { type: 5 } or { type: 6 } for components
      Note over I,W: wait for in-flight response if needed
      W-->>I: response
      I->>R: PATCH /webhooks/{appId}/{token}/messages/@original
      R->>D: edit original message
    end
  end
```

Verification uses the raw request bytes, not re-serialized JSON. `deferWindowMs` is clamped to at most 2500ms. Deferred responses use type 5 for channel messages and type 6 for component updates. A worker response of type 8 (autocomplete) or 9 (modal submit) that arrives within the window is returned verbatim.

## Registration, provisioning, and deploy

Registration is the config file plus referenced secrets in the gateway stack environment. Discord provisioning is separate and runs through `bun run provision`:

- `check` — validates the bot token, reads the application and remote commands, and exits non-zero on command drift.
- `apply [--dry-run]` — sets the interactions endpoint URL when interactions are enabled and upserts the configured command set.
- `invite` — prints the OAuth2 invite URL using the configured application id.

The gateway also syncs configured commands at agent startup when interactions are enabled; failures are logged as warnings. Config lives in `proxmox-scripts` under `lxc-alpine-docker/stacks/agent-gateway/config/`, with one YAML file per agent and secrets referenced by env name.

## Operational invariants

- The gateway is agent-agnostic: no agent names or domain logic live in gateway code; behavior comes from per-agent config.
- One Discord application/bot per agent, one socket per token, immutable agent IDs.
- The internal listener is never published; the public listener answers interactions only.
- Secrets are referenced by env name, never stored in config or logs. The logger redacts values whose env names end in `DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `GATEWAY_TOKEN`, or `STT_API_KEY`.
- The gateway holds no persistent state. A restart re-identifies every bot; there is no unbounded message buffer or replay queue.
- Per-agent runtime failures are isolated. Invalid config fails the whole boot; socket and worker failures stay within their agent.
- Logs go to stdout as one JSON object per line with the agent in the logger scope. Worker log shipping is best-effort, so stdout remains the floor.
