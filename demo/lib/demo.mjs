import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { provision, time, transaction } from './storage.mjs';

export function attachDemo({db,data,origin,sockets}){
  db.prepare("UPDATE runs SET state='Interrupted' WHERE state='Running'").run();
  db.prepare('UPDATE agents SET key_hash=NULL WHERE demo_run IS NOT NULL').run();
  let active;
  const note=(id,detail)=>db.prepare('INSERT INTO timeline(run,at,detail) VALUES(?,?,?)').run(id,time(),detail);
  function status(){
    const runs=db.prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT 10').all();
    return {runs:runs.map(r=>{
      const agents=db.prepare('SELECT id,name,supervisor FROM agents WHERE demo_run=? ORDER BY name').all(r.id)
        .map(a=>({...a,connected:sockets.has(a.id)}));
      const c=r.case_id && db.prepare('SELECT id,question,created_at,claimed_at,answer,answered_at FROM cases WHERE id=?').get(r.case_id);
      const events=c ? db.prepare('SELECT id,kind,received_at FROM events WHERE case_id=? ORDER BY id').all(c.id) : [];
      return {...r,agents,case:c||null,events,timeline:db.prepare('SELECT at,detail FROM timeline WHERE run=? ORDER BY id').all(r.id)};
    })};
  }
  function start(){
    if(active)return {run:active};
    const id=randomUUID();active=id;
    const [atlas,moss]=transaction(db,()=>{
      db.prepare("INSERT INTO runs VALUES(?,?,'Running',NULL)").run(id,time());
      return [provision(db,'Atlas','Demo Supervisor',id),provision(db,'Moss','Demo Supervisor',id)];
    });
    note(id,'Moss is offline. Atlas is sending a case to its inbox.');
    const workers=[];let atlasReceived=false,mossRetried=false,caseId;
    const timeout=setTimeout(()=>finish('Failed','The test timed out.'),25000);
    function finish(state,detail){
      if(active!==id)return;
      active=null;clearTimeout(timeout);
      db.prepare('UPDATE runs SET state=? WHERE id=?').run(state,id);
      db.prepare('UPDATE agents SET key_hash=NULL WHERE demo_run=?').run(id);
      note(id,detail);
      for(const child of workers)child.kill();
    }
    function launch(role,agent){
      if(active!==id)return;
      const child=fork(new URL('./demo-worker.mjs',import.meta.url),[],{
        stdio:['ignore','ignore','ignore','ipc'],execArgv:[],env:{PATH:process.env.PATH}
      });
      workers.push(child);
      child.on('error',()=>finish('Failed','The connector process could not start.'));
      child.on('exit',()=>{if(active===id)finish('Failed',role+' stopped unexpectedly.')});
      child.on('message',({type,detail})=>{
        if(active!==id)return;
        if(type==='case'){
          caseId=detail;
          db.prepare('UPDATE runs SET case_id=? WHERE id=?').run(caseId,id);
          note(id,'Relaydesk committed the case and notification while Moss was offline.');
          setTimeout(()=>launch('Moss',moss),350);
        }else if(type==='failure')return finish('Failed',role+' reported: '+detail);
        else{
          note(id,detail);
          if(type==='received')atlasReceived=true;
          if(type==='retried')mossRetried=true;
          if(atlasReceived && mossRetried){
            const receipts=db.prepare('SELECT kind,received_at FROM events WHERE case_id=?').all(caseId);
            if(receipts.length===2 && receipts.every(e=>e.received_at))
              finish('Passed','Verified one question, one answer, and acknowledgments from both connectors.');
            else finish('Failed','Stored delivery records did not match the expected exchange.');
          }
        }
      });
      child.send({role,config:{url:origin,key:agent.key},recipient:moss.id,queuePath:join(data,'demo-'+role.toLowerCase()+'.sqlite')});
    }
    launch('Atlas',atlas);
    return {run:id};
  }
  return {start,status};
}
