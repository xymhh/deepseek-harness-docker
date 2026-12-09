// Tests for proxy.js — no dependencies, run with: node --test tests/proxy.test.js
// Spins up a fake upstream "dsh" server and the real proxy as a child process.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PROXY = path.join(ROOT, 'proxy.js');

const PASSWORD = 'test-password-1234';
const USER = 'admin';

// --- Fake upstream ---------------------------------------------------------
let upstream;
let upstreamPort;
let lastRequest = null;

function startUpstream() {
  return new Promise((resolve) => {
    upstream = http.createServer((req, res) => {
      lastRequest = { url: req.url, headers: { ...req.headers } };
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${upstreamPort}/?token=abc123` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: lastRequest.headers }));
    });
    upstream.on('upgrade', (req, socket) => {
      lastRequest = { url: req.url, headers: { ...req.headers }, upgrade: true };
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n');
      socket.write('hello-upstream');
      socket.on('data', (chunk) => {
        if (chunk.toString().includes('hello-client')) socket.write('got-it');
      });
    });
    upstream.listen(0, '127.0.0.1', () => {
      upstreamPort = upstream.address().port;
      resolve();
    });
  });
}

function stopUpstream() {
  return new Promise((resolve) => (upstream ? upstream.close(resolve) : resolve()));
}

// --- Proxy child -----------------------------------------------------------
function startProxy({ port, upstream: upPort, password = PASSWORD, extraEnv = {} }) {
  const child = spawn(process.execPath, [PROXY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PROXY_PORT: String(port),
      DSH_HOST: '127.0.0.1',
      DSH_PORT: String(upPort),
      DSH_AUTH_USER: USER,
      DSH_AUTH_PASSWORD: password,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  return {
    child,
    stderr: () => stderr,
    waitReady: async () => {
      const deadline = Date.now() + 10000;
      for (;;) {
        try {
          await new Promise((resolve, reject) => {
            const s = net.connect(port, '127.0.0.1');
            s.once('connect', () => {
              s.end();
              resolve();
            });
            s.once('error', reject);
          });
          return;
        } catch {
          if (Date.now() > deadline) throw new Error('proxy did not start in time');
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    },
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

let proxy;
const PROXY_PORT = 18081;

before(async () => {
  await startUpstream();
  proxy = startProxy({ port: PROXY_PORT, upstream: upstreamPort });
  await proxy.waitReady();
});

after(() => {
  proxy.stop();
  return stopUpstream();
});

test('health endpoint answers 200 without auth when upstream is up', async () => {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/_health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('no credentials -> 401 with WWW-Authenticate', async () => {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /Basic/);
});

test('wrong password -> 401', async () => {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { authorization: basic(USER, 'wrong-password-000') },
  });
  assert.equal(res.status, 401);
});

test('correct credentials -> proxied, Host/Origin rewritten, auth stripped', async () => {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/some/path?x=1`, {
    headers: {
      authorization: basic(USER, PASSWORD),
      origin: 'https://dsh.example.com',
      referer: 'https://dsh.example.com/',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(lastRequest.url, '/some/path?x=1');
  assert.equal(lastRequest.headers.host, `127.0.0.1:${upstreamPort}`);
  assert.equal(lastRequest.headers.origin, `http://127.0.0.1:${upstreamPort}`);
  assert.equal(lastRequest.headers.referer, `http://127.0.0.1:${upstreamPort}`);
  assert.equal(lastRequest.headers.authorization, undefined);
  assert.ok(lastRequest.headers['x-forwarded-for']);
});

test('absolute loopback redirect Location is rewritten to the browser host', async () => {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/redirect`, {
    headers: { authorization: basic(USER, PASSWORD) },
    redirect: 'manual',
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `http://127.0.0.1:${PROXY_PORT}/?token=abc123`);
});

test('websocket upgrade with credentials is piped both ways', async () => {
  await new Promise((resolve, reject) => {
    const socket = net.connect(PROXY_PORT, '127.0.0.1', () => {
      socket.write(
        'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${PROXY_PORT}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n' +
          `Authorization: ${basic(USER, PASSWORD)}\r\n\r\n`,
      );
    });
    let buf = '';
    let done = false;
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      if (buf.includes('hello-upstream') && !done) {
        done = true;
        socket.write('hello-client');
      }
      if (buf.includes('got-it')) {
        socket.end();
        resolve();
      }
    });
    socket.on('error', reject);
    setTimeout(() => reject(new Error(`upgrade test timed out, got: ${JSON.stringify(buf)}`)), 10000);
  });
  assert.equal(lastRequest.upgrade, true);
  assert.equal(lastRequest.headers.host, `127.0.0.1:${upstreamPort}`);
});

test('websocket upgrade without credentials is refused', async () => {
  await new Promise((resolve, reject) => {
    const socket = net.connect(PROXY_PORT, '127.0.0.1', () => {
      socket.write(
        'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${PROXY_PORT}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
    });
    socket.on('close', () => {
      try {
        assert.match(buf, /401/);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    socket.on('error', reject);
    setTimeout(() => reject(new Error('unauthenticated upgrade test timed out')), 10000);
  });
});

test('rate limit: repeated failures -> 429', async () => {
  const port = 18082;
  const limited = startProxy({
    port,
    upstream: upstreamPort,
    extraEnv: { DSH_AUTH_RATE_MAX: '3', DSH_AUTH_RATE_WINDOW_MS: '60000', DSH_AUTH_RATE_BLOCK_MS: '60000' },
  });
  await limited.waitReady();
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { authorization: basic(USER, 'wrong-password-000') },
      });
      assert.equal(res.status, 401);
    }
    const blocked = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { authorization: basic(USER, PASSWORD) },
    });
    assert.equal(blocked.status, 429);
  } finally {
    limited.stop();
  }
});

test('health endpoint reports 503 when upstream is down', async () => {
  const port = 18083;
  const lonely = startProxy({ port, upstream: 18199 }); // nothing listens here
  await lonely.waitReady();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/_health`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.upstream, 'down');
  } finally {
    lonely.stop();
  }
});

test('fail closed: no password and auth not disabled -> exits non-zero', async () => {
  const child = spawn(process.execPath, [PROXY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PROXY_PORT: '18084',
      DSH_AUTH_USER: USER,
      DSH_AUTH_PASSWORD: '',
      DSH_AUTH_DISABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.match(stderr, /DSH_AUTH_PASSWORD/);
});
