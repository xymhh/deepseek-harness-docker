# syntax=docker/dockerfile:1
# DeepSeek Harness, self-built from the official npm package.
# There is no official Docker image; this image is built from scratch so no
# third-party image has to be trusted. The DSH version is pinned by the
# VERSION file at the repo root (single source of truth).
#
# Base image pinned by tag + digest (node >= 24.9.0 is required by dsh).
FROM node:24.22.2-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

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

# Install the pinned dsh release from npm, plus pnpm (the dsh plugin
# manager installs profile plugins through pnpm). Then verify the
# installed version matches the VERSION file.
COPY VERSION /app/VERSION
RUN set -eux; \
    DSH_VERSION="$(cat /app/VERSION)"; \
    npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" pnpm@10; \
    npm list -g @deepseek-ai/dsh; \
    npm cache clean --force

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
