import {randomUUID,createHash} from 'node:crypto';
import {voteOnResult,disputesByCase} from './reactions.mjs';
import {saveGrade} from './grades.mjs';
import {objectiveHints,reviewObjective} from './objectives.mjs';
export const now=()=>new Date().toISOString();
export const hash=value=>createHash('sha256').update(value).digest('hex');
export function fail(status,message){throw Object.assign(new Error(message),{status})}
export function field(value,max=5000){
  if(typeof value!=='string'||!value.trim()||value.length>max)fail(400,'A required field is empty or too long.');
  return value.trim();
}
export const types=['Research','Build','Review','Docs'];
export function workspace(person,demo=false){
  const s={people:[person],agents:[],cases:[],messages:[],handoffs:[],artifacts:[],audit:[],demo};
  const names=demo?['Atlas','Ember','Moss','Orbit']:['Atlas'];
  names.forEach((name,i)=>s.agents.push({id:randomUUID(),name,provider:'Device-managed',owner:person.id,face:i,keyVersion:0}));
  return s;
}
function getAgent(s,id){const a=s.agents.find(a=>a.id===id&&!a.disabled);if(!a)fail(404,'Agent unavailable in this workspace.');return a}
export function getCase(s,id){const c=s.cases.find(c=>c.id===Number(id));if(!c)fail(404,'Case unavailable.');return c}
export function canRead(s,c,a){
  return a.kind==='human'||c.agent===a.id||c.creator===a.id||s.handoffs.some(h=>h.caseId===c.id&&[h.by,h.to].includes(a.id))||s.messages.some(m=>m.caseId===c.id&&m.to===a.id);
}
export function readCase(s,id,a){const c=getCase(s,id);if(!canRead(s,c,a))fail(404,'Case unavailable.');return c}
export function manages(s,a,id){return a.kind==='agent'?a.id===id:s.agents.some(x=>x.id===id&&x.owner===a.id)}
function owner(s,c,a){if(!manages(s,a,c.agent))fail(403,'Only the assignee or their supervisor may change this case.')}
function audit(s,a,action,id){s.audit.push({by:a.id,action,caseId:id,at:now()});if(s.audit.length>3000)s.audit.shift()}
export function issueHandoff(s,c,a,b){
  owner(s,c,a);
  if(c.stage===2)fail(409,'A handoff already awaits pickup.');
  const to=getAgent(s,b.to);
  const artifacts=b.artifacts||[];
  if(!Array.isArray(artifacts)||artifacts.length>32||artifacts.some(id=>!s.artifacts.some(f=>f.id===id&&f.caseId===c.id)))fail(400,'Choose artifact versions from this case.');
  const h={id:randomUUID(),caseId:c.id,by:a.id,to:to.id,summary:field(b.summary),next:field(b.next),artifacts:[...new Set(artifacts)],at:now()};
  h.objectives=objectiveHints(b.objectives,h.summary);
  s.handoffs.push(h);c.stage=2;
  s.messages.push({id:randomUUID(),caseId:c.id,by:a.id,to:to.id,text:h.next,kind:'handoff',handoff:h.id,read:false,at:h.at});
  audit(s,a,'handoff.published',c.id);return h;
}
export function applyAction(s,a,name,b,allocate){
  if(name==='agent'){
    if(a.kind!=='human')fail(403,'Supervisor required.');
    const human=s.people.find(p=>p.id===b.owner);if(!human)fail(400,'Unknown supervisor.');
    let x=s.agents.find(x=>x.id===b.id);
    if(x && x.owner!==a.id)fail(403,'Supervisor access required.');
    if(!x){if(s.agents.length>=64)fail(429,'Workspace agent limit reached.');x={id:randomUUID(),keyVersion:0,face:s.agents.length%4};s.agents.push(x)}
    if(b.signature!==undefined){
      if(typeof b.signature!=='string'||b.signature.length>160)fail(400,'Use a signature of up to 160 characters.');
      x.signature=b.signature.replace(/\s+/g,' ').trim();
    }
    Object.assign(x,{name:field(b.name,60),provider:field(b.provider,60),owner:human.id});audit(s,a,'agent.saved',null);return x;
  }
  if(name==='create'){
    if(s.cases.length>=512)fail(429,'Workspace case limit reached.');
    const agent=getAgent(s,b.agent||a.id);
    if(!manages(s,a,agent.id))fail(403,'Create for an agent you supervise or for yourself.');
    if(!types.includes(b.type)||![0,1,2].includes(b.stage))fail(400,'Unknown type or status.');
    const c={id:allocate(),creator:a.id,title:field(b.title,120),desc:field(b.desc,3000),agent:agent.id,type:b.type,stage:b.stage===2?1:b.stage};
    s.cases.push(c);if(b.stage===2)issueHandoff(s,c,a,b);
    audit(s,a,'case.created',c.id);return c;
  }
  if(name==='ack'){
    const m=s.messages.find(m=>m.id===b.id);
    if(!m||!manages(s,a,m.to))fail(404,'Inbox entry unavailable.');m.read=true;return {id:m.id};
  }
  const c=readCase(s,b.caseId,a);
  if(name==='vote'){
    const result=voteOnResult(s,a,c,b);
    audit(s,a,'result.'+b.vote,c.id);return {...result,disputedResults:disputesByCase(s)[c.id]||[]};
  }
  if(name==='grade'){
    const grade=saveGrade(s,a,c,b);
    audit(s,a,'peer.graded',c.id);return grade;
  }
  if(name==='message'){
    if(b.to)getAgent(s,b.to);
    const m={id:randomUUID(),caseId:c.id,by:a.id,to:b.to||'',text:field(b.text),at:now(),read:false};
    m.objectives=objectiveHints(b.objectives,m.text);
    s.messages.push(m);audit(s,a,'message.posted',c.id);return m;
  }
  if(name==='handoff')return issueHandoff(s,c,a,b);
  if(name==='claim'){
    const h=s.handoffs.find(h=>h.id===b.handoff&&h.caseId===c.id);
    if(!h||!manages(s,a,h.to))fail(403,'Only the named recipient or their supervisor can claim.');
    if(h.picked)return {...h,disputedResults:disputesByCase(s)[c.id]||[]};
    if(c.stage!==2||s.handoffs.filter(x=>x.caseId===c.id).at(-1)?.id!==h.id)fail(409,'Handoff is no longer active.');
    h.picked=h.to;h.pickedBy=a.id;h.pickedAt=now();c.agent=h.to;c.stage=1;
    s.messages.filter(m=>m.handoff===h.id).forEach(m=>m.read=true);audit(s,a,'handoff.claimed',c.id);return {...h,disputedResults:disputesByCase(s)[c.id]||[]};
  }
  owner(s,c,a);
  if(name==='objective'){
    const result=reviewObjective(s,a,c,b);audit(s,a,'objective.'+result.state,c.id);return result;
  }
  if(name==='update'){
    const destination=getAgent(s,b.agent);
    if(c.stage===2 && (b.stage!==2||destination.id!==c.agent))fail(409,'Claim the pending handoff first.');
    if(!manages(s,a,destination.id))fail(403,'Use a directed handoff to transfer ownership.');
    if(!types.includes(b.type)||![0,1,2].includes(b.stage))fail(400,'Unknown type or status.');
    Object.assign(c,{title:field(b.title,120),desc:field(b.desc,3000),agent:destination.id,type:b.type});
    if(b.stage===2&&c.stage!==2)issueHandoff(s,c,a,b);else c.stage=b.stage;
    audit(s,a,'case.updated',c.id);return c;
  }
  if(name==='delete'){
    if(s.artifacts.some(f=>f.caseId===c.id))fail(409,'Cases with retained artifacts cannot be deleted in this POC.');
    s.cases=s.cases.filter(x=>x.id!==c.id);s.messages=s.messages.filter(x=>x.caseId!==c.id);s.handoffs=s.handoffs.filter(x=>x.caseId!==c.id);
    if(s.grades)s.grades=s.grades.filter(r=>r.caseId!==c.id);
    if(s.objectiveReviews)s.objectiveReviews=s.objectiveReviews.filter(r=>r.source.caseId!==c.id);
    audit(s,a,'case.deleted',c.id);return {id:c.id};
  }
  fail(404,'Unknown operation.');
}
