import WebSocket from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export async function api(config, path, body) {
  const response = await fetch(new URL(path, config.url), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    redirect: 'error'
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Request failed'), {status: response.status});
  return result;
}

// The callback receives the same event ID on local recovery. External side effects
// should use that ID as their idempotency key, as the reply API does.
export async function listen(config, {queuePath, handle, signal, observe = () => {}, interruptBeforeAck}) {
  const queue = new DatabaseSync(queuePath);
  queue.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS inbox(agent TEXT, event INTEGER, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent,event))');
  let agent;
  let backoff = 200;
  async function processPending(id) {
    for (const row of queue.prepare('SELECT * FROM inbox WHERE agent=? AND event=? AND done=0').all(agent,id)) {
      if (signal?.aborted) return;
      await handle(JSON.parse(row.payload), config);
      queue.prepare('UPDATE inbox SET done=1 WHERE agent=? AND event=?').run(agent, row.event);
    }
  }
  try {
    while (!signal?.aborted) {
      let socket;
      const abort = () => socket?.terminate();
      try {
        agent ||= (await api(config, '/api/me')).id;
        const {ticket} = await api(config, '/api/connections', {});
        const url = new URL('/socket', config.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(url, {headers:{Authorization:'Bearer ' + ticket},handshakeTimeout:5000});
        signal?.addEventListener('abort', abort, {once:true});
        if (signal?.aborted) {socket.on('error',()=>{});abort();break}
        await new Promise((resolve,reject) => {
          let chain = Promise.resolve();
          let fault;
          const sent = new Set();
          const ack = id => {sent.add(id);socket.send(JSON.stringify({type:"ack",id}))};
          function schedule(work) {
            chain = chain.then(async () => {if (!fault) await work()}).catch(error => {fault=error;socket.terminate()});
          }
          socket.once('error', err => {fault ||= err});
          socket.once('open', () => {backoff=200;observe('connected')});
          socket.on('message', raw => schedule(async () => {
            if (socket.readyState !== WebSocket.OPEN) return;
            const frame = JSON.parse(raw);
            if (frame.type === 'ready') {
              // ready follows outstanding deliveries. Previously acknowledged jobs
              // that survived a crash can now be resumed from the local queue.
              for (const row of queue.prepare("SELECT event FROM inbox WHERE agent=? AND done=0").all(agent)) {
                if (!sent.has(row.event)) ack(row.event);
              }
            } else if (frame.type === 'event') {
              if (socket.readyState !== WebSocket.OPEN) return;
              const event = frame.event;
              const fresh = queue.prepare('INSERT OR IGNORE INTO inbox(agent,event,payload) VALUES(?,?,?)')
                .run(agent,event.id,JSON.stringify(event)).changes;
              observe(fresh ? 'saved' : 'replayed', event);
              if (interruptBeforeAck?.(event)) {
                observe('interrupted',event);
                socket.terminate();
                return;
              }
              ack(event.id);
            } else if (frame.type === 'acknowledged') {
              observe('acknowledged',frame.id);
              await processPending(frame.id);
            }
          }));
          socket.once('close', code => {
            if(code===4001)fault=Object.assign(new Error('A newer connector took over this identity'),{status:409});
            chain.then(() => fault ? reject(fault) : resolve());
          });
        });
      } catch (error) {
        if ([401,403,409].includes(error.status)) throw error;
        observe('retry', error.message);
      } finally {
        signal?.removeEventListener('abort',abort);
        if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }
      if (!signal?.aborted) {
        await delay(backoff, undefined, {signal}).catch(()=>{});
        backoff = Math.min(5000,backoff*2);
      }
    }
  } finally {queue.close()}
}
