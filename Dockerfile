FROM oven/bun:1 AS base
WORKDIR /app

RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /app/data && chown bun:bun /app/data

ARG GATEWAY_VERSION=dev
ENV GATEWAY_VERSION=$GATEWAY_VERSION
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

USER bun
ENV PORT=8090
EXPOSE 8090 8091
HEALTHCHECK --interval=15s --timeout=5s --retries=3 CMD ["bun", "-e", "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["bun", "run", "src/index.ts"]
