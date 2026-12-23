ARG CLI_IMAGE=docker:29-cli
FROM ${CLI_IMAGE} AS cli
FROM node:22-bookworm-slim
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN docker compose version
WORKDIR /app
COPY scripts/enterprise/package*.json ./scripts/enterprise/
RUN npm ci --prefix scripts/enterprise --omit=dev --ignore-scripts --no-audit --no-fund
COPY scripts/enterprise/config.mjs scripts/enterprise/ledger.mjs scripts/enterprise/models.mjs scripts/enterprise/server.mjs scripts/enterprise/sso.mjs ./scripts/enterprise/
COPY lib/web-auth.ts ./lib/
COPY scripts/tenants.mjs scripts/tenant-admin.mjs scripts/tenant-server.mjs scripts/tenant-self.mjs ./scripts/
COPY deploy/tenants/admin ./deploy/tenants/admin
COPY app/native-theme.css ./app/native-theme.css
CMD ["node", "scripts/tenant-server.mjs"]
