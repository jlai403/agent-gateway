export function getOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Agent Gateway Admin API",
      version: "1.0.0",
      description:
        "Internal control plane for agent registration. Unauthenticated on the internal listener until Pocket ID auth is added.",
    },
    paths: {
      "/admin/agents": {
        get: {
          operationId: "listAgents",
          summary: "List registered agents",
          responses: {
            "200": {
              description: "Registered agents",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["agents"],
                    properties: {
                      agents: { type: "array", items: { $ref: "#/components/schemas/AgentDocument" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/admin/agents/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        get: {
          operationId: "getAgent",
          summary: "Get one agent",
          responses: {
            "200": {
              description: "Agent document",
              content: { "application/json": { schema: { $ref: "#/components/schemas/AgentDocument" } } },
            },
            "404": { description: "Agent not found" },
          },
        },
        put: {
          operationId: "putAgent",
          summary: "Create or fully replace an agent",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AgentConfig" } } },
          },
          responses: {
            "200": {
              description: "Agent updated",
              content: { "application/json": { schema: { $ref: "#/components/schemas/AgentDocument" } } },
            },
            "201": {
              description: "Agent created",
              content: { "application/json": { schema: { $ref: "#/components/schemas/AgentDocument" } } },
            },
            "400": { description: "Schema-invalid config, missing referenced env var, or id mismatch" },
            "409": { description: "Duplicate bot token or interactions host/path collision" },
          },
        },
        delete: {
          operationId: "deleteAgent",
          summary: "Delete an agent",
          responses: {
            "200": { description: "Agent deleted" },
            "404": { description: "Agent not found" },
          },
        },
      },
      "/admin/import": {
        post: {
          operationId: "importAgents",
          summary: "Atomically upsert a batch of agents",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["agents"],
                  properties: {
                    agents: { type: "array", items: { $ref: "#/components/schemas/AgentConfig" } },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Batch applied" },
            "400": { description: "Schema-invalid config, missing referenced env var, or id mismatch" },
            "409": { description: "Duplicate id, duplicate bot token, or interactions host/path collision" },
          },
        },
      },
      "/admin/openapi.json": {
        get: {
          operationId: "getOpenApiDocument",
          summary: "This OpenAPI description",
          responses: { "200": { description: "OpenAPI 3.1 document" } },
        },
      },
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Gateway health and per-agent status",
          responses: { "200": { description: "Health document" } },
        },
      },
      "/agents/{id}/health": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        get: {
          operationId: "getAgentHealth",
          summary: "Agent health",
          responses: {
            "200": { description: "Agent health" },
            "401": { description: "Missing or wrong agent bearer token" },
            "404": { description: "Agent not found" },
          },
        },
      },
    },
    components: {
      schemas: {
        AgentConfig: {
          type: "object",
          additionalProperties: false,
          required: ["discord", "inbound", "interactions"],
          properties: {
            id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
            discord: { type: "object" },
            events: { type: "object" },
            message: { type: "object" },
            inbound: { type: "object" },
            interactions: { type: "object" },
            presence: { type: "object" },
            commands: { type: "array" },
            typing: { type: "object" },
            logging: { type: "object" },
          },
        },
        AgentDocument: {
          type: "object",
          required: ["id", "config", "createdAt", "updatedAt"],
          properties: {
            id: { type: "string" },
            config: { $ref: "#/components/schemas/AgentConfig" },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
          },
        },
      },
    },
  };
}
