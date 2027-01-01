# Agent Gateway

**Agent**:
A worker application plus its Discord application, identity and agent route.
_Avoid_: Server, service, bot (when meaning the whole agent)

**Worker**:
The agent's HTTP service behind the seam. Transport-agnostic; holds no Discord token.
_Avoid_: Consumer, backend

**Bot connection**:
One Discord WebSocket plus REST context for one bot token.
_Avoid_: Socket, instance

**Agent route**:
The gateway's configuration, credentials, worker URL and behaviour for one agent, persisted in SQLite and managed by the registry.
_Avoid_: Route entry, server

**Gateway**:
The single multi-agent transport container and process. Hosts every bot connection and routes messages, events and interactions to workers.
_Avoid_: Sidecar, gateway instance

**Gateway stack**:
The Komodo stack containing the gateway container, shared Whisper service and the `agents` Docker network.

**Registration**:
Adding, updating or deleting an agent route through the admin API or import, persisted in SQLite. Distinct from Discord provisioning.

**Discord provisioning**:
Creating/updating the Discord application, commands and interactions URL for an agent.
_Avoid_: Registration

**Seam**:
The internal HTTP contract between gateway and worker, namespaced per agent under `/agents/<id>`.

**Agent id**:
Immutable lowercase DNS-safe key for an agent. Used in hostnames, route paths, env prefixes and worker aliases.
