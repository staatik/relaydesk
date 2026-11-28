import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'https://relaydesk.example-tailnet.ts.net';

async function launch(env) {
  const dir = await mkdtemp(join(tmpdir(), 'relaydesk-host-'));
  const child = spawn(process.execPath, ['pull-server.mjs'], {
    cwd: root, env: {...process.env, RELAYDESK_DATA: dir, PORT: '0', RELAY_S3_BUCKET: '', ...env},
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let errors = '';
  child.stderr.on('data', d => errors += d);
  const line = await Promise.race([
    once(child.stdout, 'data').then(([s]) => String(s)),
    once(child, 'exit').then(() => { throw Object.assign(Error('exited'), {stderr: errors}); })
  ]);
  const port = Number(line.match(/:(\d+)/)[1]);
  return {child, port, line, stop: async () => { if (child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; } }};
}

// fetch() cannot set Host, so use http.request to imitate a reverse proxy.
function call(port, {path, method = 'GET', host, origin, body, cookie}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({host: '127.0.0.1', port, path, method, headers: {
      Host: host, ...(origin ? {Origin: origin} : {}), ...(cookie ? {Cookie: cookie} : {}),
      'X-Relaydesk': 'ui', 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json',
      ...(data ? {'Content-Length': Buffer.byteLength(data)} : {})
    }}, res => {
      let text = ''; res.on('data', c => text += c);
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null}));
    });
    req.on('error', reject); req.end(data);
  });
}

test('refuses to listen beyond loopback without an HTTPS public address', async () => {
  await assert.rejects(launch({RELAYDESK_BIND: '0.0.0.0', RELAYDESK_PUBLIC_URL: ''}), e => /RELAYDESK_PUBLIC_URL/.test(e.stderr));
  await assert.rejects(launch({RELAYDESK_PUBLIC_URL: 'http://relaydesk.example.com'}), e => /https/.test(e.stderr));
});

test('hosted mode behind an HTTPS proxy', {timeout: 30000}, async t => {
  const s = await launch({RELAYDESK_BIND: '0.0.0.0', RELAYDESK_PUBLIC_URL: PUBLIC});
  t.after(s.stop);
  assert.match(s.line, /public https:\/\/relaydesk\.example-tailnet\.ts\.net/);
  const pub = new URL(PUBLIC).host, local = '127.0.0.1:' + s.port;

  // Hosts: the public name and loopback (proxy rewrote Host) are accepted, anything else is refused.
  assert.equal((await call(s.port, {path: '/healthz', host: pub})).status, 200);
  assert.equal((await call(s.port, {path: '/healthz', host: local})).status, 200);
  assert.equal((await call(s.port, {path: '/healthz', host: 'evil.example:8742'})).status, 403);
  assert.equal((await call(s.port, {path: '/healthz', host: pub})).headers['strict-transport-security'], 'max-age=31536000');

  const config = (await call(s.port, {path: '/v1/config', host: pub})).json;
  assert.deepEqual(config, {demo: false, signup: true, hosted: true});
  assert.equal((await call(s.port, {path: '/v1/demo', method: 'POST', host: pub, origin: PUBLIC, body: {}})).status, 404);

  // A foreign browser origin is rejected even with an allowed host.
  const creds = {name: 'Owner', username: 'owner', password: randomUUID()};
  assert.equal((await call(s.port, {path: '/v1/signup', method: 'POST', host: pub, origin: 'https://evil.example', body: creds})).status, 403);

  // The first account bootstraps a workspace; the cookie is Secure. Proxy may rewrite Host to loopback.
  const first = await call(s.port, {path: '/v1/signup', method: 'POST', host: local, origin: PUBLIC, body: creds});
  assert.equal(first.status, 200);
  const setCookie = first.headers['set-cookie'][0];
  assert.match(setCookie, /; Secure/);
  const cookie = setCookie.split(';')[0];

  // After that, signup needs an invitation.
  assert.equal((await call(s.port, {path: '/v1/config', host: pub})).json.signup, false);
  const stranger = {name: 'Stranger', username: 'stranger', password: randomUUID()};
  assert.equal((await call(s.port, {path: '/v1/signup', method: 'POST', host: pub, origin: PUBLIC, body: stranger})).status, 403);
  const {code} = (await call(s.port, {path: '/v1/invite', method: 'POST', host: pub, origin: PUBLIC, body: {}, cookie})).json;
  const invited = await call(s.port, {path: '/v1/signup', method: 'POST', host: pub, origin: PUBLIC, body: {...stranger, invite: code}});
  assert.equal(invited.status, 200);
});

test('local mode is unchanged: demo and open signup stay available', {timeout: 30000}, async t => {
  const s = await launch({RELAYDESK_PUBLIC_URL: ''});
  t.after(s.stop);
  assert.match(s.line, /^Relaydesk http:\/\/127\.0\.0\.1:\d+/);
  const local = '127.0.0.1:' + s.port;
  assert.deepEqual((await call(s.port, {path: '/v1/config', host: local})).json, {demo: true, signup: true, hosted: false});
  const r = await call(s.port, {path: '/v1/demo', method: 'POST', host: local, origin: 'http://' + local, body: {}});
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.headers['set-cookie'][0], /Secure/);
  assert.equal((await call(s.port, {path: '/healthz', host: 'relaydesk.example-tailnet.ts.net'})).status, 403);
});
