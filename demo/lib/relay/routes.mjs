// HTTP routes for projects, threads and their logs (/v2). Authentication, host and origin checks,
// throttling and JSON parsing happen in pull-server.mjs before these run.

import {randomUUID} from 'node:crypto';
import {fail, field, hash, now} from '../pull/domain.mjs';
import {applyRelayAction, recheckReplay, homeView, projectView, threadView, inboxView, getThread, ensure} from './domain.mjs';

const MAX_FILE = 8 * 1024 * 1024;

export async function relayRoute({req, res, url, actor, repo, objects, send, json, bytes, reauthorize}) {
  const path = url.pathname;
  const method = req.method;
  const state = () => ensure(repo.load(actor.space));

  if (method === 'GET' && path === '/v2/home') return send(res, 200, homeView(state(), actor));

  let m = /^\/v2\/projects\/([\w-]+)$/.exec(path);
  if (method === 'GET' && m) return send(res, 200, projectView(state(), m[1], actor));

  m = /^\/v2\/threads\/(\d+)$/.exec(path);
  if (method === 'GET' && m) return send(res, 200, threadView(state(), m[1], actor));

  if (method === 'GET' && path === '/v2/inbox') {
    if (actor.kind !== 'agent') fail(403, 'Agent key required.');
    return send(res, 200, inboxView(state(), actor));
  }

  m = /^\/v2\/actions\/([\w-]+)$/.exec(path);
  if (method === 'POST' && m) {
    const body = await json(req);
    reauthorize();
    const result = repo.mutate(
      actor,
      req.headers['idempotency-key'],
      hash(path + JSON.stringify(body)),
      (s, allocate) => applyRelayAction(s, actor, m[1], body, allocate),
      s => recheckReplay(s, actor, body)
    );
    return send(res, 200, result);
  }

  m = /^\/v2\/threads\/(\d+)\/files(?:\/([a-f0-9-]+))?$/.exec(path);
  if (m) {
    const {thread} = getThread(state(), m[1], actor);
    if (method === 'GET' && m[2]) {
      const file = state().artifacts.find(f => f.id === m[2] && f.threadId === thread.id);
      if (!file) fail(404, 'File unavailable.');
      const content = await objects.get(file.id);
      if (hash(content) !== file.sha256) fail(502, 'Stored file failed verification.');
      reauthorize();
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
        'X-Content-SHA256': file.sha256
      });
      return res.end(content);
    }
    if (method === 'POST' && !m[2]) return upload({req, res, url, actor, repo, objects, send, bytes, reauthorize, threadId: thread.id, path});
  }

  fail(404, 'Unknown route.');
}

// The owner agent or any supervisor can attach a file. Bytes go to the store under a fresh
// server-generated key first; the record is committed only if the caller still has access.
async function upload({req, res, url, actor, repo, objects, send, bytes, reauthorize, threadId, path}) {
  const allowed = s => {
    const {thread} = getThread(ensure(s), threadId, actor);
    if (actor.kind === 'agent' && thread.owner !== actor.id) fail(403, 'Only the owning agent or a supervisor can attach files.');
    return thread;
  };
  allowed(repo.load(actor.space));
  const name = field(url.searchParams.get('name'), 120);
  if (/[\x00-\x1f\x7f/\\]/.test(name)) fail(400, 'Invalid filename.');
  const key = field(req.headers['idempotency-key'], 150);
  const content = await bytes(req, MAX_FILE);
  const sha256 = hash(content);
  if (req.headers['x-content-sha256'] !== sha256) fail(422, 'SHA-256 mismatch.');
  const id = randomUUID();
  await objects.put(id, content);
  let kept = false;
  try {
    reauthorize();
    const result = repo.mutate(actor, key, hash(path + '\n' + name + '\n' + sha256), s => {
      ensure(s);
      const thread = allowed(s);
      if (s.artifacts.length >= 512 || s.artifacts.reduce((sum, f) => sum + f.size, 0) + content.length > 64 * 1024 * 1024)
        fail(429, 'Workspace file quota reached.');
      const version = 1 + s.artifacts.filter(f => f.threadId === thread.id && f.name === name).length;
      const file = {id, name, version, sha256, size: content.length, threadId: thread.id, by: actor.id, at: now()};
      s.artifacts.push(file);
      thread.updatedAt = file.at;
      s.audit.push({by: actor.id, action: 'file.uploaded', subject: id, at: file.at});
      return file;
    }, s => allowed(s));
    kept = result.id === id;
    return send(res, 201, result);
  } finally {
    if (!kept) await objects.remove(id);
  }
}
