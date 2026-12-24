# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
# No dependency runs install scripts. node-pty loads its prebuilt linux-x64 and linux-arm64
# binaries without them, and the root postinstall only fixes macOS binaries.
RUN npm ci --ignore-scripts

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
# What the npm package holds, as `files` in package.json: no build cache, no dev dependencies.
RUN rm -rf .next/cache && find .next -name '*.js.map' -delete && npm prune --omit=dev

FROM node:24-bookworm-slim AS base
ENV NODE_ENV=production \
    HOME=/home/node \
    PORT=30141 \
    PI_WEB_HOSTNAME=0.0.0.0 \
    PI_WEB_NO_OPEN=1

# The slim base lacks ca-certificates. Bootstrap HTTPS from Node's bundled
# roots, then return apt to the system store once ca-certificates is installed.
RUN node -e "require('fs').writeFileSync('/tmp/node-ca.crt',require('tls').rootCertificates.join('\n'),{mode:0o644})" \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && echo 'Acquire::https::CaInfo "/tmp/node-ca.crt"; Acquire::Retries "3";' > /etc/apt/apt.conf.d/80pi-bootstrap \
    && apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git openssh-client python3 python3-venv \
    && rm -f /etc/apt/apt.conf.d/80pi-bootstrap /tmp/node-ca.crt \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /home/node/.pi/agent /home/node/.agents/skills /home/node/pi-cwd \
    && mkdir -p /workspace \
    && chown -R node:node /home/node/.pi /home/node/.agents /home/node/pi-cwd /workspace

FROM base AS extensions
WORKDIR /app/tenant-extensions
COPY deploy/tenants/extensions/package*.json ./
RUN npm ci --legacy-peer-deps --ignore-scripts --omit=dev --no-audit --no-fund --engine-strict
RUN apt-get update && apt-get install -y --no-install-recommends g++ make \
    && npm_config_nodedir=/usr/local npm rebuild better-sqlite3 tree-sitter tree-sitter-qmljs \
    && node -e "require('better-sqlite3')(':memory:').close(); require('tree-sitter'); require('tree-sitter-qmljs')"

FROM base AS runtime
WORKDIR /app
COPY --from=extensions /app/tenant-extensions ./tenant-extensions
COPY --from=build --chown=node:node /app/bin ./bin
COPY --from=build --chown=node:node /app/lib/browser-open.js ./lib/browser-open.js
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/next.config.ts /app/package.json ./
USER node
COPY scripts/verify-tenant-extensions.mjs ./scripts/verify-tenant-extensions.mjs
RUN --network=none node scripts/verify-tenant-extensions.mjs
# Verify the CLI and its runtime imports before publishing the image.
RUN node bin/pi-web.js --help > /dev/null

EXPOSE 30141
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}`).then(r => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "bin/pi-web.js"]
