# syntax=docker/dockerfile:1
# DeepSeek Harness, self-built from the official npm package.
# There is no official Docker image; this image is built from scratch so no
# third-party image has to be trusted. The DSH version is pinned by the
# VERSION file at the repo root (single source of truth).
#
# Base image pinned by tag + digest (node >= 24.9.0 is required by dsh).
#
# Builder stage. Two things the slim image gets wrong on its own:
# - npm 11 (bundled with Node 24) blocks install scripts by default, so
#   the native helpers dsh needs (koffi, node-pty, dsh-subprocess-local)
#   never finish installing. They are allowed explicitly below.
# - The require-builtin native binding is resolved by its loader from an
#   optional platform package, with a local-build path as fallback. The
#   loader also copies the binary into a /tmp native cache by default,
#   which is fragile in a read-only container, so the image disables the
#   cache (ENV below) and materializes the local-build fallback path as
#   well, giving the loader two in-image ways to find the binary.
# Build tools stay in this stage only: they are the fallback if a
# package's prebuild download fails and node-gyp has to compile instead.
FROM node:24.22.2-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS builder
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 make g++; \
    rm -rf /var/lib/apt/lists/*

# Install the pinned dsh release from npm, plus pnpm (the dsh plugin
# manager installs profile plugins through pnpm). Install scripts are
# allowed for the four packages that need them (npm 11 blocks them by
# default). Then verify the installed version matches the VERSION file,
# materialize the require-builtin local-build fallback, and verify every
# native binary the runtime needs is actually present — a build that
# silently ships a broken image must fail here instead.
COPY VERSION /app/VERSION
RUN set -eux; \
    DSH_VERSION="$(cat /app/VERSION)"; \
    npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs "@deepseek-ai/dsh@${DSH_VERSION}" pnpm@10; \
    npm list -g @deepseek-ai/dsh; \
    npm cache clean --force; \
    ARCH="$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')"; \
    RB_SRC="$(find /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules -path "*node-addon-require-builtin-linux-${ARCH}-gnu/prebuilt/linux-${ARCH}-gnu-napi-v9.node" | head -n 1)"; \
    [ -n "${RB_SRC}" ] || (echo "FATAL: require-builtin prebuild missing after install" >&2; exit 1); \
    RB_DST_DIR="/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/node-addon-require-builtin/build/napi/napi-v9-linux-${ARCH}-gnu"; \
    mkdir -p "${RB_DST_DIR}"; \
    cp "${RB_SRC}" "${RB_DST_DIR}/require_builtin.node"; \
    [ -f "${RB_DST_DIR}/require_builtin.node" ] || (echo "FATAL: require-builtin local fallback missing" >&2; exit 1); \
    find /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules -path "*node-pty/prebuilds/linux-${ARCH}/pty.node" | grep -q . || (echo "FATAL: node-pty prebuild missing after install" >&2; exit 1); \
    node -e "const m=require('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/node-addon-require-builtin'); const i=m.getBindingInfo(); console.log('require-builtin binding:', JSON.stringify(i)); if (!i || i.product !== 'require-builtin') { console.error('FATAL: require-builtin binding did not load'); process.exit(1); }"

FROM node:24.22.2-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9
# Runtime tooling the final stage was missing (the builder had python3 /
# make / g++ only): Python 3, git/curl/wget/jq/unzip/zip, CA certs, build
# tools and tini, so dsh's agent can run model-generated code without
# reinstalling them on every start.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 python3-venv python3-pip git curl wget jq unzip zip ca-certificates make g++ tini; \
    rm -rf /var/lib/apt/lists/*; \
    ln -sf /usr/bin/python3 /usr/local/bin/python
COPY --from=builder /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=builder /usr/local/bin/dsh /usr/local/bin/dsh
# npm's global shim for pnpm is a tiny launcher that resolves
# `../dist/pnpm.cjs` relative to its own path, which does not exist once the
# package lives under /usr/local/lib/node_modules. Point the commands at the
# real entry point instead of shipping the broken shim.
RUN set -eux; \
    rm -f /usr/local/bin/pnpm /usr/local/bin/pnpx; \
    ln -sf /usr/local/lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm; \
    ln -sf /usr/local/lib/node_modules/pnpm/bin/pnpx.cjs /usr/local/bin/pnpx; \
    /usr/local/bin/pnpm --version

# npm installs a generated launcher at /usr/local/bin/dsh that imports a
# sibling bin-*.js; that sibling is only shipped inside the package. Link it
# here so Node resolves the real path (and therefore the bundled node_modules).
RUN set -eux;     BIN_JS="$(find /usr/local/lib/node_modules/@deepseek-ai/dsh/lib -maxdepth 1 -type f -name 'bin-*.js' | head -n 1)";     test -n "${BIN_JS}";     ln -sf "${BIN_JS}" "/usr/local/bin/$(basename "${BIN_JS}")"

ENV NODE_ENV=production \
    # All dsh-owned state lives in /data (DSH_HOME + HOME), so one volume
    # holds sessions, settings, credentials and the pnpm store.
    HOME=/data \
    DSH_HOME=/data \
    DSH_TELEMETRY_DISABLED=1 \
    # Load the require-builtin native binding straight from the image
    # instead of copying it into a /tmp cache first: the copy is fragile
    # in a read-only container, and the image already carries the binary
    # plus its local-build fallback.
    NARB_DISABLE_NATIVE_CACHE=1 \
    DSH_HOST=127.0.0.1 \
    DSH_PORT=3080 \
    PROXY_HOST=0.0.0.0 \
    PROXY_PORT=8080 \
    # Package caches live under /data/.cache so they survive restarts
    # instead of being rebuilt in the container's writable layer.
    npm_config_cache=/data/.cache/npm \
    PIP_CACHE_DIR=/data/.cache/pip \
    UV_CACHE_DIR=/data/.cache/uv \
    UV_PYTHON_INSTALL_DIR=/data/.cache/uv-python \
    XDG_CACHE_HOME=/data/.cache

WORKDIR /workspace

# Non-root user. /data and /workspace are the persistent volumes.
COPY proxy.js entrypoint.sh /app/
COPY patches /app/patches
RUN set -eux; \
    groupadd -r dsh -g 1001; \
    useradd -r -u 1001 -g dsh -d /data -m dsh; \
    mkdir -p /data /workspace /data/.cache; \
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
