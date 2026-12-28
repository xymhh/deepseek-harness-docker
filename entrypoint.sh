#!/bin/sh
# Entrypoint for xymhh/deepseek-harness.
# Starts dsh (web profile, loopback only) and the auth proxy in front of it.
# The proxy is the only thing listening on 0.0.0.0; dsh itself never leaves
# the container's loopback interface.
set -eu

DSH_PORT="${DSH_PORT:-3080}"
PROXY_PORT="${PROXY_PORT:-8080}"
LOG_FILE="${DSH_LOG_FILE:-/data/dsh.log}"

PUBLIC_ARGS=""
if [ -n "${DSH_PUBLIC_URL:-}" ]; then
  # Advertises the browser-facing address in the printed launch URL and
  # DSH_WEB_URL. This grants no trust; the proxy's Host rewrite is what
  # admits requests through dsh's trustedHosts fence.
  PUBLIC_ARGS="--public-url ${DSH_PUBLIC_URL}"
fi

# Truncate the log so the token watcher below cannot pick up a stale
# launch URL from a previous container start (the log lives in /data).
: > "${LOG_FILE}"

echo "[entrypoint] starting dsh web on 127.0.0.1:${DSH_PORT} (session-log upload disabled via profile patch)"
# shellcheck disable=SC2086
dsh --profile web --patch /app/patches/disable-session-log.yml --no-open --port "${DSH_PORT}" ${PUBLIC_ARGS} >> "${LOG_FILE}" 2>&1 &
DSH_PID=$!

# Surface the one-time launch URL: dsh prints it at startup; opening it
# once exchanges the token for a persistent cookie. If DSH_PUBLIC_URL was
# set, the printed URL already uses the public host; otherwise rewrite the
# loopback host to it so the link is usable through the tunnel.
(
  for _ in $(seq 1 45); do
    if URL=$(grep -aoE 'https?://[^[:space:]")]*token=[A-Za-z0-9._~%+=-]+' "${LOG_FILE}" 2>/dev/null | head -n 1); [ -n "${URL}" ]; then
      case "${URL}" in
        http://127.0.0.1:3080*)
          if [ -n "${DSH_PUBLIC_URL:-}" ]; then
            URL="${DSH_PUBLIC_URL}${URL#http://127.0.0.1:3080}"
          fi
          ;;
      esac
      echo "[entrypoint] first login (one-time launch URL, open once through the proxy): ${URL}"
      echo "[entrypoint] after that, the browser keeps a persistent cookie; later visits need only the proxy password."
      break
    fi
    sleep 2
  done
  if [ -z "${URL:-}" ]; then
    echo "[entrypoint] no launch URL seen in ${LOG_FILE} yet; check with: docker logs deepseek-harness 2>&1 | grep -oE 'https?://[^ ]*token=[^ ]*'"
  fi
) &
TOKEN_WATCHER_PID=$!

node /app/proxy.js &
PROXY_PID=$!

trap 'kill "${DSH_PID}" "${PROXY_PID}" "${TOKEN_WATCHER_PID}" 2>/dev/null || true' TERM INT

# Exit if either main process dies, so the container restarts cleanly.
while kill -0 "${DSH_PID}" 2>/dev/null && kill -0 "${PROXY_PID}" 2>/dev/null; do
  sleep 2
done
echo "[entrypoint] a child process exited; shutting down."
kill "${DSH_PID}" "${PROXY_PID}" "${TOKEN_WATCHER_PID}" 2>/dev/null || true
exit 1
