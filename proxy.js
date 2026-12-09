#!/usr/bin/env node
/**
 * Minimal reverse proxy for DeepSeek Harness (dsh) web UI.
 *
 * Zero dependencies — Node.js standard library only.
 *
 * Why a proxy at all:
 *   - `dsh web` binds a loopback address only (`--host 0.0.0.0` is rejected),
 *     so something must listen on 0.0.0.0 for the container / Cloudflare
 *     Tunnel to reach it.
 *   - DSH's /api has an anti-DNS-rebinding fence (trustedHosts): any
 *     non-loopback Host gets 403. This proxy rewrites Host/Origin/Referer
 *     to the loopback listener, which the fence always accepts — the same
 *     trick community images (smanx) use. The public hostname therefore
 *     never needs to be registered with DSH.
 *   - Since 0.2.2-rc.5, DSH authenticates the browser itself with a
 *     one-time ?token= launch URL that becomes a persistent cookie. That
 *     stays as-is; this proxy adds a first gate (HTTP Basic Auth) so an
 *     exposed tunnel is not open to the internet before the DSH cookie
 *     exists. Cloudflare Tunnel provides TLS; the proxy is plain HTTP.
 *
 * Environment:
 *   PROXY_HOST / PROXY_PORT   listen address (default 0.0.0.0:8080)
 *   DSH_HOST / DSH_PORT       upstream dsh listener (default 127.0.0.1:3080)
 *   DSH_AUTH_USER             Basic Auth username (default "admin")
 *   DSH_AUTH_PASSWORD         Basic Auth password — REQUIRED, min 12 chars,
 *                             unless DSH_AUTH_DISABLED=true. Fail closed.
 *   DSH_AUTH_DISABLED         "true" to disable proxy auth (only behind
 *                             another auth layer, e.g. Cloudflare Access)
 *   DSH_AUTH_RATE_MAX         failed logins per window before block (def 10)
 *   DSH_AUTH_RATE_WINDOW_MS   window for counting failures (def 10 min)
 *   DSH_AUTH_RATE_BLOCK_MS    how long a blocked IP is refused (def 15 min)
 *
 * Endpoints:
 *   GET /_health  no auth; 200 when the upstream dsh listener answers a
 *                  TCP connect, 503 otherwise. Used by the Docker
 *                  HEALTHCHECK.
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';

const PROXY_HOST = process.env.PROXY_HOST || '0.0.0.0';
const PROXY_PORT = Number(process.env.PROXY_PORT || '8080');
const DSH_HOST = process.env.DSH_HOST || '127.0.0.1';
const DSH_PORT = Number(process.env.DSH_PORT || '3080');
const AUTH_USER = process.env.DSH_AUTH_USER || 'admin';
const AUTH_DISABLED = process.env.DSH_AUTH_DISABLED === 'true';
const AUTH_PASSWORD = process.env.DSH_AUTH_PASSWORD || '';
const RATE_MAX = Number(process.env.DSH_AUTH_RATE_MAX || '10');
const RATE_WINDOW_MS = Number(process.env.DSH_AUTH_RATE_WINDOW_MS || String(10 * 60 * 1000));
const RATE_BLOCK_MS = Number(process.env.DSH_AUTH_RATE_BLOCK_MS || String(15 * 60 * 1000));
const AUTO_LOGIN = process.env.DSH_AUTO_LOGIN !== 'false';
const DSH_LOG_FILE = process.env.DSH_LOG_FILE || '/data/dsh.log';
const AUTO_LOGIN_COOKIE = 'dsh_auto_login';

if (!AUTH_DISABLED) {
  if (!AUTH_PASSWORD || AUTH_PASSWORD.length < 12) {
    console.error(
      '[proxy] FATAL: DSH_AUTH_PASSWORD must be set (min 12 characters) ' +
        'unless DSH_AUTH_DISABLED=true. Refusing to start without auth.',
    );
    process.exit(1);
  }
} else {
  console.warn(
    '[proxy] WARNING: proxy auth disabled (DSH_AUTH_DISABLED=true). ' +
      'Only use this behind another auth layer (e.g. Cloudflare Access).',
  );
}

// Constant-time credential check: compare SHA-256 of "user:password".
const EXPECTED_HASH = createHash('sha256')
  .update(`${AUTH_USER}:${AUTH_PASSWORD}`)
  .digest();

function checkAuth(req) {
  if (AUTH_DISABLED) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded;
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const got = createHash('sha256').update(decoded).digest();
  return got.length === EXPECTED_HASH.length && timingSafeEqual(got, EXPECTED_HASH);
}

// --- Rate limiting on failed logins (per client IP) -----------------------
// The real client IP comes from Cloudflare via CF-Connecting-IP (or
// X-Forwarded-For); fall back to the socket address for direct access.
const failures = new Map(); // ip -> { attempts: number[], blockedUntil: number }

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf.split(',')[0].trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isBlocked(ip) {
  const rec = failures.get(ip);
  if (!rec) return false;
  const now = Date.now();
  if (rec.blockedUntil > now) return true;
  rec.attempts = rec.attempts.filter((t) => now - t < RATE_WINDOW_MS);
  if (rec.attempts.length === 0) failures.delete(ip);
  return false;
}

function recordFailure(ip) {
  const now = Date.now();
  let rec = failures.get(ip);
  if (!rec) {
    rec = { attempts: [], blockedUntil: 0 };
    failures.set(ip, rec);
  }
  rec.attempts = rec.attempts.filter((t) => now - t < RATE_WINDOW_MS);
  rec.attempts.push(now);
  if (rec.attempts.length >= RATE_MAX) {
    rec.blockedUntil = now + RATE_BLOCK_MS;
    console.warn(`[proxy] rate-limit: blocking ${ip} for ${RATE_BLOCK_MS / 1000}s after ${rec.attempts.length} failed logins`);
  }
}

function recordSuccess(ip) {
  failures.delete(ip);
}

// --- Header handling ------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
]);

function forwardedProto(req) {
  const xfp = req.headers['x-forwarded-proto'];
  if (typeof xfp === 'string' && xfp) return xfp.split(',')[0].trim();
  return 'http';
}

// Build the headers to send upstream. Host/Origin/Referer are rewritten to
// the loopback listener so DSH's trustedHosts fence always admits the
// request. The proxy's Basic Auth header is stripped — DSH never sees it.
function forwardHeaders(req, { isUpgrade = false } = {}) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === 'host' || lower === 'authorization') continue;
    if (!isUpgrade && lower === 'upgrade') continue;
    headers[key] = value;
  }
  headers.host = `${DSH_HOST}:${DSH_PORT}`;
  if (req.headers.origin) headers.origin = `http://${DSH_HOST}:${DSH_PORT}`;
  if (req.headers.referer) headers.referer = `http://${DSH_HOST}:${DSH_PORT}`;
  headers['x-forwarded-for'] = clientIp(req);
  headers['x-forwarded-proto'] = forwardedProto(req);
  if (isUpgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade || 'websocket';
  }
  return headers;
}

// DSH may redirect with an absolute loopback Location (e.g. the launch
// token exchange). Rewrite it to the browser-facing host so the browser
// does not try to reach 127.0.0.1:3080 directly.
function rewriteLocation(location, req) {
  const upstreamPrefix = `http://${DSH_HOST}:${DSH_PORT}`;
  if (typeof location === 'string' && location.startsWith(upstreamPrefix)) {
    const scheme = forwardedProto(req);
    return `${scheme}://${req.headers.host}${location.slice(upstreamPrefix.length)}`;
  }
  return location;
}

function upstreamAlive() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: DSH_HOST, port: DSH_PORT, timeout: 2000 });
    socket.once('connect', () => {
      socket.end();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

function proxyRequest(req, res) {
  const upstream = http.request(
    {
      host: DSH_HOST,
      port: DSH_PORT,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req),
    },
    (upRes) => {
      const headers = {};
      for (const [key, value] of Object.entries(upRes.headers)) {
        if (HOP_BY_HOP.has(key.toLowerCase())) continue;
        headers[key] = key.toLowerCase() === 'location' ? rewriteLocation(value, req) : value;
      }
      res.writeHead(upRes.statusCode || 502, headers);
      upRes.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    console.error(`[proxy] upstream error: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain' });
    }
    res.end('Bad gateway: DeepSeek Harness is not responding yet. Retry in a few seconds.\n');
  });
  req.pipe(upstream);
}

function unauthorized(res, rateLimited = false) {
  if (rateLimited) {
    res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '60' });
    res.end('Too many failed login attempts. Try again later.\n');
    return;
  }
  res.writeHead(401, {
    'content-type': 'text/plain',
    'www-authenticate': 'Basic realm="deepseek-harness", charset="UTF-8"',
  });
  res.end('Authentication required.\n');
}

function readLaunchToken() {
  try {
    const text = fs.readFileSync(DSH_LOG_FILE, 'utf8');
    const matches = [...text.matchAll(/[?&]token=([A-Za-z0-9._~%+=-]+)/g)];
    return matches.length ? matches[matches.length - 1][1] : '';
  } catch {
    return '';
  }
}

function tokenMarker(token) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

// The marker must name the server instance that issued the dsh cookie: a
// container rebuild rotates dsh's signing secret, so an old marker would
// skip the exchange and leave the browser on dsh's 401 page.
function hasAutoLoginCookie(req, token) {
  const expected = tokenMarker(token);
  return (req.headers.cookie || '').split(';').some((part) => {
    const [name, value] = part.split('=').map((item) => item.trim());
    return name === AUTO_LOGIN_COOKIE && value === expected;
  });
}

// DSH 0.2.2-rc.5 authenticates the browser with a one-time ?token= launch URL
// and turns it into a persistent cookie. Do that exchange on the server side
// so the visitor lands straight in the UI instead of copying a URL out of the
// container log.
function autoLogin(req, res, token) {
  if (!token) return false;
  const upstream = http.request(
    {
      host: DSH_HOST,
      port: DSH_PORT,
      method: 'GET',
      path: `/?token=${encodeURIComponent(token)}`,
      headers: { host: `${DSH_HOST}:${DSH_PORT}` },
    },
    (upRes) => {
      const cookies = upRes.headers['set-cookie'] || [];
      const list = Array.isArray(cookies) ? cookies : [cookies];
      if (!list.length) {
        proxyRequest(req, res);
        return;
      }
      list.push(
        `${AUTO_LOGIN_COOKIE}=${tokenMarker(token)}; Path=/; Max-Age=2592000; SameSite=Lax`,
      );
      res.writeHead(302, { location: '/', 'set-cookie': list });
      res.end();
    },
  );
  upstream.on('error', () => proxyRequest(req, res));
  upstream.end();
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url || '/';
    if (url === '/_health' || url.startsWith('/_health?')) {
      const ok = await upstreamAlive();
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: ok ? 'ok' : 'degraded', upstream: ok ? 'up' : 'down' }));
      return;
    }
    const ip = clientIp(req);
    if (isBlocked(ip)) {
      unauthorized(res, true);
      return;
    }
    if (!checkAuth(req)) {
      recordFailure(ip);
      unauthorized(res);
      return;
    }
    recordSuccess(ip);
    const pathOnly = url.split('?')[0];
    const launchToken = AUTO_LOGIN ? readLaunchToken() : '';
    if (
      AUTO_LOGIN &&
      req.method === 'GET' &&
      pathOnly === '/' &&
      !url.includes('token=') &&
      !hasAutoLoginCookie(req, launchToken) &&
      autoLogin(req, res, launchToken)
    ) {
      return;
    }
    proxyRequest(req, res);
  } catch (err) {
    console.error(`[proxy] handler error: ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('Bad gateway.\n');
  }
});

server.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req);
  if (isBlocked(ip) || !checkAuth(req)) {
    if (!checkAuth(req)) recordFailure(ip);
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  recordSuccess(ip);
  // `agent: false` is required for upgrades: a pooled keep-alive socket
  // cannot be switched to another protocol, and reusing one makes Node
  // destroy the request (the "socket hang up" seen in the logs).
  const upstream = http.request({
    host: DSH_HOST,
    port: DSH_PORT,
    method: req.method,
    path: req.url,
    headers: forwardHeaders(req, { isUpgrade: true }),
    agent: false,
  });
  // A rejected handshake comes back as an ordinary HTTP response, not an
  // upgrade. Relay it so the browser (and the operator) see why instead of
  // the socket silently dying.
  upstream.on('response', (upRes) => {
    const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}`.trim()];
    for (const [key, value] of Object.entries(upRes.headers)) {
      if (key.toLowerCase() === 'connection') continue;
      lines.push(`${key}: ${value}`);
    }
    lines.push('connection: close', '', '');
    console.warn(`[proxy] upgrade rejected by upstream: ${upRes.statusCode} ${req.url}`);
    socket.write(lines.join('\r\n'));
    socket.destroy();
  });

  upstream.on('upgrade', (upRes, upSocket, upHead) => {
    // RFC 6455 requires both headers on the 101. HOP_BY_HOP strips
    // `connection` from the upstream copy, so put it back explicitly;
    // without it strict clients reject the handshake and reconnect forever.
    const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade'];
    for (const [key, value] of Object.entries(upRes.headers)) {
      const lower = key.toLowerCase();
      if (lower === 'connection' || HOP_BY_HOP.has(lower)) continue;
      lines.push(`${key}: ${value}`);
    }
    if (!upRes.headers.upgrade) lines.push('Upgrade: websocket');
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    // Bytes that arrived with the client's upgrade request go upstream;
    // bytes that arrived with the upstream 101 response go to the client.
    if (head && head.length > 0) upSocket.write(head);
    if (upHead && upHead.length > 0) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
  });
  upstream.on('error', (err) => {
    console.error(`[proxy] upgrade error: ${err.message}`);
    socket.destroy();
  });
  upstream.end();
});

server.listen(PROXY_PORT, PROXY_HOST, () => {
  console.log(`[proxy] listening on ${PROXY_HOST}:${PROXY_PORT} -> ${DSH_HOST}:${DSH_PORT} (auth ${AUTH_DISABLED ? 'DISABLED' : 'enabled'})`);
});
