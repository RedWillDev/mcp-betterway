FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
LABEL org.opencontainers.image.source="https://github.com/RedWillDev/mcp-betterway" \
      org.opencontainers.image.description="MCP Betterway local gateway" \
      org.opencontainers.image.version="1.5.7"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir /data && chown node:node /data
COPY src ./src
COPY docker/gateway.json ./config.json
USER node
CMD ["node", "src/main.ts", "--config", "/app/config.json", "--http"]
