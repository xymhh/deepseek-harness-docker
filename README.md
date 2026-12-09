# deepseek-harness-docker

Self-built Docker image for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(`dsh`), with CI that rebuilds automatically when upstream releases a new
version.

Image: `ghcr.io/xymhh/deepseek-harness`

## Why build it yourself

DeepSeek publishes **no official Docker image** — the supported install is
`npx @deepseek-ai/dsh web` or a source build. Every Docker image out there
(1Panel, moelin, runzhliu, smanx, ...) is a third-party repackaging of that
same npm package, each with its own reverse proxy, auth scheme, and update
lag. Building from scratch means:

- the DSH code comes straight from npm, version-pinned in the `VERSION`
  file (single source of truth — the Dockerfile installs exactly that);
- the only extra code is a ~300-line stdlib-only Node proxy in this repo,
  which you can read in one sitting;
- no Caddy, no Chromium, no extra services — Cloudflare Tunnel provides
  TLS, so the container stays plain HTTP behind it;
- CI watches upstream and rebuilds on new releases, so the image never
  silently goes stale.

## What is inside

| Piece | What it does |
|---|---|
| `dsh` (npm `@deepseek-ai/dsh`, pinned) | The agent harness, web profile on loopback `127.0.0.1:3080` |
| `proxy.js` | Listens on `0.0.0.0:8080`, forwards HTTP + WebSocket to dsh, rewrites Host/Origin/Referer to loopback (satisfies dsh's trustedHosts fence), enforces HTTP Basic Auth, rate-limits failed logins, serves `/_health` |
| `patches/disable-session-log.yml` | Profile patch that sets `session-log-deepseek.enabled: false` — see Privacy below |
| `entrypoint.sh` | Starts dsh + proxy, prints the one-time launch URL on first boot |

No Caddy: TLS terminates at Cloudflare (Tunnel), not in the container.
No Chromium: browser automation is not bundled; add it only if you need
dsh's browser tools.

## Runtime tooling

The image now includes Python 3 (`python` and `python3`, with venv/pip),
git, curl, wget, jq, unzip, zip, CA certificates, make/g++ and tini in the
runtime stage, so the agent can run model-generated code that needs them.
npm, pip and uv caches live under `/data/.cache` (persisted with the data
volume), and `/tmp` is a 1 GiB tmpfs.

## Quick start

```sh
cp .env.example .env
# edit .env: set DSH_AUTH_PASSWORD (min 12 chars) and DSH_PUBLIC_URL
docker compose up -d
```

Then:

1. Watch the first-boot log for the one-time launch URL:
   `docker logs deepseek-harness 2>&1 | grep "first login"`.
   Open that URL **once** through your public address — it exchanges the
   token for a persistent cookie. Later visits need only the proxy
   username/password.
2. If you use the bundled `cloudflared` service (uncomment it in
   `docker-compose.yml` and set `CF_TUNNEL_TOKEN`), the tunnel makes the
   proxy reachable at your Cloudflare hostname. Otherwise point your own
   reverse proxy / tunnel at `http://<host>:8080`.

Volumes: `./data:/data` holds all dsh state (sessions, settings,
credentials, pnpm store); `./workspace:/workspace` is the working
directory dsh operates in. Keep the workspace separate from anything
you care about — the agent runs model-generated code there.

## Cloudflare Tunnel setup

1. Cloudflare dashboard -> Zero Trust -> Networks -> Tunnels -> create a
   tunnel, copy its token into `.env` as `CF_TUNNEL_TOKEN`.
2. Add a public hostname, e.g. `dsh.example.com`, with service
   `http://dsh:8080` (or `http://<host-ip>:8080` if cloudflared runs
   outside compose).
3. Uncomment the `cloudflared` service in `docker-compose.yml` and
   `docker compose up -d`.
4. Set `DSH_PUBLIC_URL=https://dsh.example.com` in `.env` so the printed
   launch URL uses the public host.

Cloudflare terminates TLS; nothing in the container does. Do **not**
publish port 8080 to the internet directly — the proxy's Basic Auth is a
gate, not a substitute for the tunnel.

## Auth

Two layers, both required on first visit:

- **Proxy Basic Auth** (`DSH_AUTH_USER`, default `admin`;
  `DSH_AUTH_PASSWORD`, required, min 12 chars). The container refuses
  to start without a password unless you explicitly set
  `DSH_AUTH_DISABLED=true` — only do that behind another auth layer
  such as Cloudflare Access. Failed logins are rate-limited per client
  IP (10 in 10 minutes -> 15 minute block).
- **DSH's own launch token**: on first boot dsh prints a one-time
  `?token=...` URL; opening it once sets a persistent cookie. The
  entrypoint prints a ready-to-open public version of this URL in the
  container log.

## Privacy: session log

By default the `session-log-deepseek` plugin uploads unaccepted log
events with DeepSeek requests (up to 8 MiB per request). This image
disables it via a profile patch (`patches/disable-session-log.yml`,
`session-log-deepseek.enabled: false`). Verified with
`dsh --profile web --patch patches/disable-session-log.yml --dump-config`,
which shows the row with `enabled: false`. If you ever remove the patch,
check the setting with that same command.

## How upstream auto-update works

- `.github/workflows/upstream-watch.yml` runs daily (03:00 UTC) and on
  manual dispatch. It runs `scripts/check-upstream.sh`, which reads the
  latest `@deepseek-ai/dsh` version from the npm registry and compares it
  with `VERSION`.
- If newer: it updates `VERSION`, commits (`[skip ci]`) and pushes to
  `main`, then builds and pushes the image in the **same run** with tags
  `<new-version>` and `latest` (linux/amd64 + linux/arm64).
- If the registry is unreachable or returns garbage, the run fails soft:
  no commit, no build, and the summary says so.
- `.github/workflows/build.yml` builds on pushes to `main` and on `v*`
  tags. Tags: the DSH version always, plus `latest` only from `main`.

To update the running container after CI pushes a new image:

```sh
docker compose pull && docker compose up -d
```

## Security notes

- Never expose port 8080 directly to the internet. Always behind the
  Cloudflare Tunnel (or an equivalent authenticated reverse proxy).
- DSH runs model-generated shell commands and file edits in `/workspace`
  with the container user's privileges. Treat the workspace as
  disposable; do not mount your home directory or credentials into it.
- The container runs as a non-root user, with a read-only root filesystem
  in compose, and no-new-privileges implied by the image design. The
  proxy only binds 8080; dsh only binds loopback 3080.
- DSH is a developer preview: expect breaking changes. This repo pins
  exact versions, so an upstream breaking change can only reach you via
  an explicit CI bump — check the release notes before pulling a new
  image after a major bump.
- Rotate `DSH_AUTH_PASSWORD` and your DeepSeek API key if either is ever
  exposed. Neither belongs in git: `.env` is gitignored, and CI needs no
  secrets beyond the default `GITHUB_TOKEN`.
