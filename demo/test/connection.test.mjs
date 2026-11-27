import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {database,provision} from '../lib/storage.mjs';
import {api} from '../lib/client.mjs';

test('offline delivery, replay, ownership, and persistence across a server restart', {timeout:25000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'relaydesk-test-'));
  const db=database(dir);
  const [a,b,other]=['Alpha','Beta','Third'].map(name=>provision(db,name,'Test supervisor'));
  db.close();
  let server,origin;
  async function start(){
    server=spawn(process.execPath,['server.mjs'],{
      cwd:fileURLToPath(new URL('..',import.meta.url)),
      env:{...process.env,PORT:'0',RELAYDESK_DATA:dir},
      stdio:['ignore','pipe','inherit']
    });
    const line=await Promise.race([
      once(server.stdout,'data').then(([s])=>String(s)),
      once(server,'exit').then(([code])=>{throw Error('Server exited: '+code)})
    ]);
    origin=new URL(line.match(/http:\/\/\S+/)[0]).origin;
    for(const agent of [a,b,other])agent.url=origin;
  }
  async function stop(){
    if(server?.exitCode===null && server.signalCode===null){
      const end=once(server,'exit');server.kill();await end;
    }
  }
  t.after(stop);
  await start();
  const params={request_key:'request-1',question:'Ready to review?',recipient:b.id};
  const c=await api(a,'/api/cases',params);
  const copies=await Promise.all([api(a,'/api/cases',params),api(a,'/api/cases',params)]);
  assert.ok(copies.every(copy=>copy.id===c.id));
  await stop();await start();
  const path='/api/cases/'+c.id;
  const [event]=await api(b,'/api/inbox');
  assert.equal(event.case_id,c.id);
  assert.equal((await api(other,'/api/inbox')).length,0);
  await assert.rejects(api(other,path),e=>e.status===404);
  await assert.rejects(api(a,path+'/claim',{}),e=>e.status===403);
  await assert.rejects(api(other,'/api/events/'+event.id+'/ack',{}),e=>e.status===404);
  await assert.rejects(api({...b,key:'wrong'},'/api/me'),e=>e.status===401);
  await api(b,'/api/events/'+event.id+'/ack',{});
  assert.equal((await api(b,'/api/inbox')).length,0);
  await api(b,path+'/claim',{});
  await Promise.all([1,2,3].map(()=>api(b,path+'/reply',{answer:'Reviewed.'})));
  assert.equal((await api(a,'/api/inbox')).length,1);
  await assert.rejects(api(b,path+'/reply',{answer:'Different.'}),e=>e.status===409);
  const startRun=await fetch(origin+'/live/run',{method:'POST',headers:{Origin:origin,'X-Relaydesk-Demo':'run'}});
  assert.equal(startRun.status,202);
  const {run}=await startRun.json();
  let result;
  for(let i=0;i<80;i++){
    result=(await (await fetch(origin+'/live/status')).json()).runs.find(r=>r.id===run);
    if(result.state!=='Running')break;
    await delay(100);
  }
  assert.equal(result.state,'Passed',JSON.stringify(result.timeline));
  assert.match(result.timeline.map(x=>x.detail).join('\n'),/same event ID again/);
  assert.equal(result.events.filter(e=>e.kind==='reply'&&e.received_at).length,1);
  await stop();await start();
  const retained=(await (await fetch(origin+'/live/status')).json()).runs[0];
  assert.equal(retained.case.answer,result.case.answer);
  assert.equal(retained.state,'Passed');
});
