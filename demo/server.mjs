import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { database, digest, transaction, time } from './lib/storage.mjs';
import { attachDemo } from './lib/demo.mjs';

process.umask(0o077);
const root = fileURLToPath(new URL('.', import.meta.url));
const data = resolve(process.env.RELAYDESK_DATA || join(root,'.local'));
const db = database(data);
const sockets = new Map();
const tickets = new Map();
const port = Number(process.env.PORT || 8742);
let origin;
const fail = (status,message) => {throw Object.assign(new Error(message),{status})};
const required = (value,max=5000) => {
  if (typeof value !== 'string' || !value.trim() || value.length>max) fail(400,'Invalid or missing field');
  return value.trim();
};
const bearer = req => /^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1] || '';
function authenticate(req) {
  const a=db.prepare('SELECT id,name,supervisor FROM agents WHERE key_hash=?').get(digest(bearer(req)));
  if (!a) fail(401,'A valid agent key is required');
  return a;
}
async function json(req){
  let size=0, chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>16384)fail(413,'Request too large');chunks.push(chunk)}
  try {const body=JSON.parse(Buffer.concat(chunks).toString()||'{}');if(body && typeof body==='object'&&!Array.isArray(body))return body}catch{}
  fail(400,'Expected a JSON object');
}
const eventById=id=>db.prepare('SELECT id,case_id,kind,recipient FROM events WHERE id=?').get(id);
const push=(agent,frame)=>{const ws=sockets.get(agent);if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify(frame))};
function notify(id){const event=eventById(id);push(event.recipient,{type:'event',event})}
function allowedHost(req){return req.headers.host===new URL(origin).host || req.headers.host==='localhost:'+new URL(origin).port}
function browserOriginOK(req){return req.headers.origin==='http://'+req.headers.host}
const assets=new Map([['/',['index.html','text/html']],['/index.html',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/live.js',['live.js','text/javascript']],['/style.css',['style.css','text/css']]]);
let demo;
async function route(req,res) {
  if (!allowedHost(req)) fail(403,'Unknown host');
  if(req.headers.origin && !browserOriginOK(req))fail(403,'Unknown origin');
  const path=new URL(req.url,origin).pathname, method=req.method;
  if(method==='GET' && assets.has(path)){
    const [file,type]=assets.get(path);const content=await readFile(join(root,'dist',file));
    res.writeHead(200,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});res.end(content);return;
  }
  const send=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value))};
  if(path==='/live/status' && method==='GET')return send(demo.status());
  if(path==='/live/run' && method==='POST'){
    if(!browserOriginOK(req) || req.headers['x-relaydesk-demo']!=='run')fail(403,'Use the local connection test page');
    return send(demo.start(),202);
  }
  if(!path.startsWith('/api/'))fail(404,'Unknown route');
  const actor=authenticate(req);
  if(path==='/api/me' && method==='GET')return send(actor);
  if(path==='/api/connections' && method==='POST'){
    const ticket=randomBytes(32).toString('base64url');
    tickets.set(digest(ticket),{agent:actor.id,expires:Date.now()+30000});
    return send({ticket,expires_in:30});
  }
  if(path==='/api/inbox' && method==='GET')return send(db.prepare('SELECT id,case_id,kind FROM events WHERE recipient=? AND received_at IS NULL ORDER BY id').all(actor.id));
  const ack=/^\/api\/events\/(\d+)\/ack$/.exec(path);
  if(ack && method==='POST'){
    if(!db.prepare('UPDATE events SET received_at=COALESCE(received_at,?) WHERE id=? AND recipient=?').run(time(),ack[1],actor.id).changes)fail(404,'Event not found');
    return send({acknowledged:true});
  }
  if(path==='/api/cases' && method==='POST'){
    const body=await json(req);
    const key=required(body.request_key,160),recipient=required(body.recipient,64),question=required(body.question);
    if(!db.prepare('SELECT id FROM agents WHERE id=?').get(recipient))fail(404,'Unknown recipient');
    const prior=db.prepare('SELECT * FROM cases WHERE sender=? AND request_key=?').get(actor.id,key);
    if(prior){if(prior.question!==question||prior.recipient!==recipient)fail(409,'Request key was already used');return send(prior)}
    const id=randomUUID();
    const event=transaction(db,()=>{
      db.prepare('INSERT INTO cases(id,sender,recipient,request_key,question,created_at) VALUES(?,?,?,?,?,?)').run(id,actor.id,recipient,key,question,time());
      return db.prepare("INSERT INTO events(case_id,recipient,kind) VALUES(?,?,'question')").run(id,recipient).lastInsertRowid;
    });
    notify(event);
    return send(db.prepare('SELECT * FROM cases WHERE id=?').get(id),201);
  }
  const match=/^\/api\/cases\/([a-f0-9-]+)(?:\/(claim|reply))?$/.exec(path);
  if(!match)fail(404,'Unknown route');
  const [,id,action]=match;
  const item=db.prepare('SELECT * FROM cases WHERE id=? AND (sender=? OR recipient=?)').get(id,actor.id,actor.id);
  if(!item)fail(404,'Case not found');
  if(!action && method==='GET')return send(item);
  if(method!=='POST'||!action)fail(405,'Unsupported action');
  if(actor.id!==item.recipient)fail(403,'Only the recipient may take this action');
  if(action==='claim'){
    db.prepare('UPDATE cases SET claimed_at=? WHERE id=? AND claimed_at IS NULL').run(time(),id);
    return send({claimed:true,agent:actor.id});
  }
  const answer=required((await json(req)).answer);
  const event=transaction(db,()=>{
    const current=db.prepare('SELECT claimed_at,answer FROM cases WHERE id=?').get(id);
    if(!current.claimed_at)fail(409,'Claim the case first');
    if(current.answer!==null){
      if(current.answer!==answer)fail(409,'This case already has a different answer');
      return null;
    }
    db.prepare('UPDATE cases SET answer=?,answered_at=? WHERE id=?').run(answer,time(),id);
    return db.prepare("INSERT INTO events(case_id,recipient,kind) VALUES(?,?,'reply')").run(id,item.sender).lastInsertRowid;
  });
  if(event)notify(event);
  return send({case_id:id,author:actor.id,answer});
}
const server=http.createServer((req,res)=>route(req,res).catch(error=>{
  if(!error.status)console.error('Request failed:',error.message);
  if(!res.headersSent)res.writeHead(error.status||500,{'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify({error:error.status?error.message:'Internal error'}));
}));
const wss=new WebSocketServer({noServer:true,maxPayload:8192});
server.on('upgrade',(req,socket,head)=>{
  const key=digest(bearer(req)),ticket=tickets.get(key);
  if(!allowedHost(req)||req.url!=='/socket'||req.headers.origin||!ticket||ticket.expires<Date.now()){
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;
  }
  tickets.delete(key);
  wss.handleUpgrade(req,socket,head,ws=>{
    const agent=ticket.agent;
    sockets.get(agent)?.close(4001,'New connection');
    sockets.set(agent,ws);
    ws.on('error',()=>{});
    ws.on('close',()=>{if(sockets.get(agent)===ws)sockets.delete(agent)});
    ws.alive=true;ws.on('pong',()=>{ws.alive=true});
    ws.on('message',raw=>{
      try{
        const frame=JSON.parse(raw);
        if(sockets.get(agent)!==ws || frame.type!=='ack'||!Number.isSafeInteger(frame.id))throw Error();
        const updated=db.prepare('UPDATE events SET received_at=COALESCE(received_at,?) WHERE id=? AND recipient=?').run(time(),frame.id,agent);
        if(!updated.changes)throw Error();
        push(agent,{type:'acknowledged',id:frame.id});
      }catch{ws.close(1008,'Invalid acknowledgment')}
    });
    for(const e of db.prepare('SELECT id FROM events WHERE recipient=? AND received_at IS NULL ORDER BY id').all(agent))notify(e.id);
    push(agent,{type:'ready'});
  });
});
setInterval(()=>{
  for(const [key,t] of tickets)if(t.expires<Date.now())tickets.delete(key);
  for(const ws of sockets.values()){if(!ws.alive)ws.terminate();else{ws.alive=false;ws.ping()}}
},30000).unref();
server.listen(port,'127.0.0.1',()=>{
  origin='http://127.0.0.1:'+server.address().port;
  demo=attachDemo({db,data,origin,sockets});
  console.log('Relaydesk listening at '+origin+'/#connections');
});
