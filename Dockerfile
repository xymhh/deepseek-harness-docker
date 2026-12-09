# syntax=docker/dockerfile:1
# DeepSeek Harness, self-built from the official npm package.
# There is no official Docker image; this image is built from scratch so no
# third-party image has to be trusted. The DSH version is pinned by the
# VERSION file at the repo root (single source of truth).
#
# Base image pinned by tag + digest (node >= 24.9.0 is required by dsh).
#
# Builder stage: dsh ships a native addon (node-addon-require-builtin)
# whose prebuild may not exist for the target; install then falls back to
# compiling from source, which needs python3/make/g++. The slim image has
# none of those, so a single-stage build silently skips the addon and dsh
# crashes on start with "Cannot find module ... require_builtin.node".
# Building here (and verifying the .node file exists) fails loudly instead
# of shipping a broken image.
FROM node:24.22.2-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS builder
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 make g++; \
    rm -rf /var/lib/apt/lists/*

# Install the pinned dsh release from npm, plus pnpm (the dsh plugin
# manager installs profile plugins through pnpm). Then verify the
# installed version matches the VERSION file, and that the native addon
# actually got built/installed.
COPY VERSION /app/VERSION
RUN set -eux; \
    DSH_VERSION="$(cat /app/VERSION)"; \
    npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" pnpm@10; \
    npm list -g @deepseek-ai/dsh; \
    npm cache clean --force; \
    find /usr/local/lib/node_modules/@deepseek-ai/dsh -name 'require_builtin.node' | grep -q . || (echo 'FATAL: require_builtin.node missing after install' >&2; exit 1)

FROM node:24.22.2-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9
COPY --from=builder /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=builder /usr/local/bin/dsh /usr/local/bin/dsh
COPY --from=builder /usr/local/bin/pnpm /usr/local/bin/pnpm
COPY --from=builder /usr/local/bin/pnpx /usr/local/bin/pnpx

ENV NODE_ENV=production \
    # All dsh-owned state lives in /data (DSH_HOME + HOME), so one volume
    # holds sessions, settings, credentials and the pnpm store.
    HOME=/data \
    DSH_HOME=/data \
    DSH_TELEMETRY_DISABLED=1 \
    DSH_HOST=127.0.0.1 \
    DSH_PORT=3080 \
    PROXY_HOST=0.0.0.0 \
    PROXY_PORT=8080

WORKDIR /workspace

# Non-root user. /data and /workspace are the persistent volumes.
COPY proxy.js entrypoint.sh /app/
COPY patches /app/patches
RUN set -eux; \
    groupadd -r dsh -g 1001; \
    useradd -r -u 1001 -g dsh -d /data -m dsh; \
    mkdir -p /data /workspace; \
    chown -R dsh:dsh /app /data /workspace; \
    chmod +x /app/entrypoint.sh

USER dsh

# dsh listens on loopback only; the proxy on 8080 is the public entry.
EXPOSE 8080
VOLUME ["/data", "/workspace"]

# Node has global fetch, so the healthcheck needs no curl in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/entrypoint.sh"]
