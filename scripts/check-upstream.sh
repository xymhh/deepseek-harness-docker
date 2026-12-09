#!/bin/sh
# Compare the pinned DSH version (VERSION file) with the latest release on
# the npm registry. Used locally and by .github/workflows/upstream-watch.yml.
#
# Usage: scripts/check-upstream.sh [version]
#   With no argument, the latest version is read from the npm registry.
#   With a version argument, that version is used instead (manual override).
#
# Prints key=value lines on stdout:
#   current=<version in VERSION>  latest=<version checked>  changed=true|false
#   status=ok|error
# Exits 0 in all cases except usage errors; a network/registry failure is
# reported as status=error (fail soft — the caller must not commit or build).
set -eu

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CURRENT="$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"

if [ "${1:-}" != "" ]; then
  LATEST="$1"
else
  LATEST="$(curl -fsSL --max-time 30 https://registry.npmjs.org/@deepseek-ai/dsh/latest 2>/dev/null \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])' 2>/dev/null || true)"
  if [ -z "${LATEST}" ]; then
    echo "current=${CURRENT}"
    echo "latest="
    echo "changed=false"
    echo "status=error"
    echo "error=npm registry unreachable or returned an unexpected payload" >&2
    exit 0
  fi
fi

# Sanity-check the version shape before anyone acts on it.
case "${LATEST}" in
  *[!0-9A-Za-z.-]*|'') echo "status=error" ; echo "error=invalid version string: ${LATEST}" >&2; exit 0 ;;
esac
if ! printf '%s' "${LATEST}" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  echo "current=${CURRENT}"
  echo "latest=${LATEST}"
  echo "changed=false"
  echo "status=error"
  echo "error=version does not look like a release: ${LATEST}" >&2
  exit 0
fi

CHANGED=false
if [ "${LATEST}" != "${CURRENT}" ]; then
  CHANGED=true
fi

echo "current=${CURRENT}"
echo "latest=${LATEST}"
echo "changed=${CHANGED}"
echo "status=ok"
