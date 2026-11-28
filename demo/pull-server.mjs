import http from 'node:http';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import {objectiveView,caseOccurrences} from './lib/pull/objectives.mjs';
import {repository} from './lib/pull/repository.mjs';
import {gradeSummary,gradeProfile,gradeFactors} from './lib/pull/grades.mjs';
import {disputesByCase} from './lib/pull/reactions.mjs';
import {objectStore} from './lib/pull/objects.mjs';
import {fail,field,hash,now,manages,readCase,applyAction} from './lib/pull/domain.mjs';
import {relayRoute} from './lib/relay/routes.mjs';

process.umask(0o077);
const root=fileURLToPath(new URL('.',import.meta.url));
const data=resolve(process.env.RELAYDESK_DATA||join(root,'.local'));
const repo=repository(data);
let config={};try{config=JSON.parse(await readFile(join(data,'s3.json'),'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
const objects=await objectStore(data,{...config,...process.env});
// Hosting. By default Relaydesk only listens on this machine. To serve other devices, put it behind an
// HTTPS proxy (Tailscale Serve, Caddy, nginx...) and set RELAYDESK_PUBLIC_URL to the address people open.
const bindAddress=process.env.RELAYDESK_BIND||'127.0.0.1';
const loopbackBind=['127.0.0.1','localhost','::1'].includes(bindAddress);
let publicUrl=null;
if(process.env.RELAYDESK_PUBLIC_URL){
  try{publicUrl=new URL(process.env.RELAYDESK_PUBLIC_URL)}catch{}
  if(!publicUrl||publicUrl.protocol!=='https:'||publicUrl.pathname!=='/'||publicUrl.search||publicUrl.hash||publicUrl.username)
    throw Error('RELAYDESK_PUBLIC_URL must be an https:// address with no path, for example https://relaydesk.your-tailnet.ts.net');
}
if(!loopbackBind&&!publicUrl)throw Error('Set RELAYDESK_PUBLIC_URL to the HTTPS address users will open before binding Relaydesk to '+bindAddress+'.');
const hosted=Boolean(publicUrl);
const flag=(name,fallback)=>process.env[name]===undefined||process.env[name]===''?fallback:process.env[name]==='1';
// On a hosted server the shared demo is off, and only the first account can sign up without an invitation.
const demoEnabled=flag('RELAYDESK_DEMO',!hosted);
const openSignup=flag('RELAYDESK_OPEN_SIGNUP',!hosted);
const cookieFlags='; Path=/; HttpOnly; SameSite=Strict'+(hosted?'; Secure':'');
const maxFile=8*1024*1024;
const paths=new Set(['index.html','app.js','live.js','reactions.js','objectives.js','walkthrough.mjs','style.css','relay.html','relay.js','relay.css']);
const counts=new Map();
function throttle(id,limit){
  let n=counts.get(id);if(!n||n.until<Date.now()){n={used:0,until:Date.now()+60000};counts.set(id,n)}
  if(++n.used>limit)fail(429,'Request limit reached. Retry in one minute.');
}
setInterval(()=>{for(const [k,v] of counts)if(v.until<Date.now())counts.delete(k)},60000).unref();
async function bytes(req,max){
  if(Number(req.headers['content-length'])>max)fail(413,'Payload too large.');
  const chunks=[];let length=0;for await(const c of req){length+=c.length;if(length>max)fail(413,'Payload too large.');chunks.push(c)}return Buffer.concat(chunks);
}
async function json(req){
  try{const v=JSON.parse((await bytes(req,32768)).toString()||'{}');if(v&&typeof v==='object'&&!Array.isArray(v))return v}catch(e){if(e.status)throw e}
  fail(400,'Expected a JSON object.');
}
let port;
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
async function route(req,res){
  // Accept the public hostname and loopback only. Some proxies pass the public Host header through,
  // others rewrite it to 127.0.0.1, so both are allowed; browser origins must still match exactly.
  const host=req.headers.host||'';
  const localHost=['127.0.0.1:'+port,'localhost:'+port,'[::1]:'+port].includes(host);
  const publicHost=hosted&&host===publicUrl.host;
  if(!localHost&&!publicHost)fail(403,'Invalid host.');
  const origins=new Set(hosted?[publicUrl.origin]:[]);if(localHost)origins.add('http://'+host);
  if(req.headers.origin&&!origins.has(req.headers.origin))fail(403,'Invalid origin.');
  const origin=publicHost?publicUrl.origin:'http://'+host;
  const url=new URL(req.url,origin),p=url.pathname,method=req.method;
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Frame-Options','DENY');
  if(hosted)res.setHeader('Strict-Transport-Security','max-age=31536000');
  if(p==='/healthz'&&method==='GET')return send(res,200,{ok:true});
  // The projects/threads UI is the default; the original case board stays at /classic for now.
  const file=p==='/'?'relay.html':p==='/classic'?'index.html':p.slice(1);
  if(method==='GET'&&paths.has(file)){
    res.setHeader('Content-Type',file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.css')?'text/css':'text/javascript');res.setHeader('Cache-Control','no-cache');
    return res.end(await readFile(join(root,'dist',file)));
  }
  if(!p.startsWith('/v1/')&&!p.startsWith('/v2/'))fail(404,'Unknown route.');
  const bearer=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
  const cookie=/\brd_session=([\w-]+)/.exec(req.headers.cookie||'')?.[1];
  if(method==='POST'&&!bearer&&req.headers['x-relaydesk']!=='ui')fail(403,'Missing same-origin request header.');
  const firstAccount=()=>!repo.db.prepare('SELECT 1 FROM users LIMIT 1').get();
  if(p==='/v1/config'&&method==='GET')return send(res,200,{demo:demoEnabled,signup:openSignup||firstAccount(),hosted});
  if(method==='POST'&&['/v1/demo','/v1/login','/v1/signup'].includes(p)){
    throttle('login',45);const b=await json(req);
    if(p==='/v1/demo'&&!demoEnabled)fail(404,'The shared demo is turned off on this server.');
    if(p==='/v1/signup'&&!b.invite&&!openSignup&&!firstAccount())fail(403,'Ask a workspace owner for an invitation code.');
    const t=p==='/v1/demo'?repo.demo():repo.login(b,p.endsWith('signup'));
    res.setHeader('Set-Cookie','rd_session='+t+'; Max-Age=86400'+cookieFlags);return send(res,200,{ok:true});
  }
  const authorize=()=>repo.authenticate(bearer||cookie||'',bearer?'agent':'human');
  const a=authorize();
  const human=()=>{if(a.kind!=='human')fail(403,'Supervisor required.')};
  throttle(a.id,180);
  if(a.kind==='agent')repo.observeClient(a,req.headers['user-agent']);
  if(p.startsWith('/v2/'))return relayRoute({req,res,url,actor:a,repo,objects,send,json,bytes,reauthorize:authorize});
  const s=repo.load(a.space);
  if(p==='/v1/logout' && method==='POST'){human();repo.db.prepare('DELETE FROM tokens WHERE digest=?').run(hash(cookie));res.setHeader('Set-Cookie','rd_session=; Max-Age=0'+cookieFlags);return send(res,200,{ok:true})}
  if(method==='GET' && (p==='/v1/board' || p==='/v1/agents/grades')){
    if(p==='/v1/board')human();
    const grouped=Map.groupBy(s.grades||[],r=>r.agentId);
    const agents=s.agents.map(agent=>({...agent,peerGrade:gradeSummary(grouped.get(agent.id)||[])}));
    if(p==='/v1/agents/grades')return send(res,200,agents.map(({id,name,peerGrade})=>({id,name,peerGrade})));
    return send(res,200,{...s,disputesByCase:disputesByCase(s),gradeFactors,agents:repo.directory(a.space,agents),me:a.id,storage:objects.name});
  }
  const grades=/^\/v1\/agents\/([\w-]+)\/grades$/.exec(p);
  if(grades && method==='GET')return send(res,200,gradeProfile(s,a,grades[1]));
  if(p==='/v1/me'&&method==='GET')return send(res,200,a);
  if(p==='/v1/invite'&&method==='POST'){
    human();if(s.demo||s.people[0].id!==a.id)fail(403,'Only a private workspace owner may invite supervisors.');
    const code=randomBytes(24).toString('base64url');repo.db.prepare('INSERT INTO invites VALUES(?,?,?)').run(hash(code),a.space,Date.now()+3600000);return send(res,201,{code});
  }
  const keyRoute=/^\/v1\/agents\/([\w-]+)\/(key|disable|trial-key)$/.exec(p);
  if(keyRoute&&method==='POST'){
    human();const x=s.agents.find(x=>x.id===keyRoute[1]&&x.owner===a.id);if(!x)fail(404,'Agent unavailable.');
    if(keyRoute[2]==='trial-key'){
      if(!s.demo||x.disabled)fail(403,'Trial credentials are only available to active demo agents.');
      return send(res,200,{id:x.id,key:repo.token(a.space,x.id,'agent',300000)});
    }
    return send(res,200,repo.atomic(()=>{
      repo.db.prepare("DELETE FROM tokens WHERE kind='agent' AND space=? AND actor=?").run(a.space,x.id);
      x.keyVersion++;x.disabled=keyRoute[2]==='disable';
      s.audit.push({by:a.id,action:x.disabled?'agent.disabled':'agent.key_issued',subject:x.id,at:now()});repo.save(a.space,s);
      return x.disabled?{disabled:true}:{id:x.id,key:repo.token(a.space,x.id,'agent',(s.demo?1:30)*86400000)};
    }));
  }
  if(p==='/v1/inbox'&&method==='GET'){
    if(a.kind!=='agent')fail(403,'Agent key required.');
    const agent=s.agents.find(x=>x.id===a.id);agent.lastChecked=now();repo.save(a.space,s);
    const disputes=disputesByCase(s);
    return send(res,200,s.messages.filter(m=>m.to===a.id&&!m.read).slice(0,100).map(m=>
      m.handoff ? {...m,disputedResults:disputes[m.caseId]||[]} : m));
  }
  const objectives=/^\/v1\/cases\/(\d+)\/objectives$/.exec(p);
  if(objectives && method==='GET'){
    const c=readCase(s,objectives[1],a);
    const offset=Number(url.searchParams.get('offset')||0);
    if(!Number.isSafeInteger(offset)||offset<0)fail(400,'Invalid objective offset.');
    const view=await objectiveView(s,c,a,offset);
    authorize();
    return send(res,200,view);
  }
  const caseRoute=/^\/v1\/cases\/(\d+)$/.exec(p);
  if(caseRoute&&method==='GET'){
    const c=readCase(s,caseRoute[1],a);
    return send(res,200,{...c,disputedResults:disputesByCase(s)[c.id]||[],objectives:caseOccurrences(s,c,a),messages:s.messages.filter(x=>x.caseId===c.id),handoffs:s.handoffs.filter(x=>x.caseId===c.id),artifacts:s.artifacts.filter(x=>x.caseId===c.id)});
  }
  const action=/^\/v1\/actions\/(\w+)$/.exec(p);
  if(action&&method==='POST'){
    const body=await json(req);authorize();
    const value=repo.mutate(a,req.headers['idempotency-key'],hash(p+JSON.stringify(body)),(state,allocate)=>{
      if(state.messages.length>=10000&&['message','handoff'].includes(action[1]))fail(429,'Workspace message quota reached.');
      return applyAction(state,a,action[1],body,allocate);
    });
    return send(res,200,value);
  }
  const art=/^\/v1\/cases\/(\d+)\/artifacts(?:\/([a-f0-9-]+))?$/.exec(p);
  if(art){
    const c=readCase(s,art[1],a);
    if(method==='GET'&&art[2]){
      const f=s.artifacts.find(x=>x.id===art[2]&&x.caseId===c.id);if(!f)fail(404,'Artifact unavailable.');
      const body=await objects.get(f.id);if(hash(body)!==f.sha256)fail(502,'Stored artifact failed verification.');
      authorize();res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(f.name),'Content-Length':body.length,'Cache-Control':'no-store','X-Content-SHA256':f.sha256});return res.end(body);
    }
    if(method==='POST'&&!art[2]){
      if(!manages(s,a,c.agent))fail(403,'The assigned agent or its supervisor may upload.');
      const name=field(url.searchParams.get('name'),120);
      if(/[\x00-\x1f\x7f/\\]/.test(name))fail(400,'Invalid filename.');
      const key=field(req.headers['idempotency-key'],150),body=await bytes(req,maxFile),sha256=hash(body);
      if(req.headers['x-content-sha256']!==sha256)fail(422,'SHA-256 mismatch.');
      const id=randomUUID();await objects.put(id,body);
      let kept=false;
      try{
        authorize();
        const result=repo.mutate(a,key,hash(p+'\n'+name+'\n'+sha256),state=>{
          const current=readCase(state,c.id,a);if(!manages(state,a,current.agent))fail(403,'Assignee changed.');
          if(state.artifacts.length>=512||state.artifacts.reduce((sum,f)=>sum+f.size,0)+body.length>64*1024*1024)fail(429,'Workspace artifact quota reached.');
          const version=1+state.artifacts.filter(x=>x.caseId===c.id&&x.name===name).length;
          const f={id,name,version,sha256,size:body.length,caseId:c.id,by:a.id,at:now()};
          state.artifacts.push(f);state.audit.push({action:'artifact.uploaded',caseId:c.id,by:a.id,artifact:id,at:f.at});return f;
        });kept=result.id===id;return send(res,201,result);
      }finally{if(!kept)await objects.remove(id)}
    }
  }
  fail(404,'Unknown route.');
}
const server=http.createServer((req,res)=>route(req,res).catch(e=>{if(!e.status)console.error('Relaydesk request failed:',e.name);if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Storage or service unavailable.'});else res.end()}));
server.listen(Number(process.env.PORT||8742),bindAddress,()=>{
  port=server.address().port;
  const local=['0.0.0.0','::'].includes(bindAddress)?'127.0.0.1':bindAddress.includes(':')?'['+bindAddress+']':bindAddress;
  console.log('Relaydesk http://'+local+':'+port+(hosted?' · public '+publicUrl.origin:'')+' · '+objects.name+(demoEnabled?'':' · demo off'));
});
