# ADR 0001: One multi-agent gateway container

**Status:** accepted

## Decision

Run one `agent-gateway` Komodo stack with a single gateway container, a shared Whisper service, and an owned `agents` Docker network. The container runs one Bun process hosting one Discord bot connection per agent and routes each agent to its worker stack over `agents`. Each agent keeps its own Discord application, bot token, config file and worker stack.

## Consequences

- One image, one deployment, one healthcheck and one public interactions listener.
- A process crash or config change reconnects every agent.
- All Discord tokens live in one container environment; per-agent tokens still isolate worker routes.
- Agent worker stacks stay independent and contain no Discord transport code.
- Config changes require a gateway restart in v1; the route registry remains separate so API/MCP registration can be added later.
