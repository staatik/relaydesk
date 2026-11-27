import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {repository} from '../lib/pull/repository.mjs';
import {applyAction,readCase} from '../lib/pull/domain.mjs';
import {objectiveView,caseOccurrences} from '../lib/pull/objectives.mjs';
import {recurringWork} from '../dist/walkthrough.mjs';

test('Paraphrased weekly handoffs, compaction, review, case visibility and persistence', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-objectives-test-'));
  let store=repository(dir);
  t.after(()=>store.db.close());
  const supervisor=store.authenticate(store.demo(),'human');
  const [atlas,moss,outsider]=store.load(supervisor.space).agents.map(a=>({...supervisor,kind:'agent',id:a.id}));
  function client(actor){
    return {
      act:async(name,body,key=randomUUID())=>store.mutate(actor,key,JSON.stringify(body),(s,allocate)=>applyAction(s,actor,name,body,allocate)),
      get:async path=>{
        const s=store.load(actor.space), c=readCase(s,path.split('/')[1],actor);
        return objectiveView(s,c,actor);
      }
    };
  }
  const agent=client(atlas);
  const ids=await recurringWork(agent,moss.id);
  assert.deepEqual(await recurringWork(agent,moss.id),ids);
  const view=()=>agent.get('cases/'+ids[2]+'/objectives');
  const third=(await view()).entries.find(e=>e.kind==='Handoff summary');
  const match=third.matches.find(m=>m.label==='Verify intake completeness' && m.objectiveId);
  assert.ok(match,'The differently worded third handoff points to the reviewed intake objective');
  const decision={caseId:ids[2],key:third.key,decision:'confirm',objectiveId:match.objectiveId,scope:'2026-W47'};
  const confirmed=await agent.act('objective',decision);
  const group=async()=>(await view()).catalog.find(g=>g.id===match.objectiveId);
  assert.equal((await group()).runs.length,3);
  await agent.act('message',{caseId:ids[2],text:'Summarized the register check. Documented the receipt format.',objectives:[
    {quote:'Summarized the register check.',label:'Verify intake completeness'},
    {quote:'Documented the receipt format.',label:'Document receipt fields'}]});
  const summary=(await view()).entries.find(e=>e.quote==='Summarized the register check.');
  const r=await agent.act('objective',{...decision,key:summary.key,scope:undefined});
  assert.equal(r.runId,confirmed.runId);
  assert.equal((await group()).runs.length,3);
  assert.equal((await group()).runs.find(x=>x.id===r.runId).evidence.length,2);
  await assert.rejects(agent.act('message',{caseId:ids[2],text:'A note.',objectives:[{quote:'Invented quote.',label:'Verified'}]}),{status:400});
  await agent.act('message',{caseId:ids[2],text:'Backfill missing submissions.'});
  const repair=(await view()).entries.find(e=>e.quote==='Backfill missing submissions.');
  assert.ok(!repair.matches.some(m=>m.objectiveId===match.objectiveId));
  await agent.act('objective',{caseId:ids[2],key:repair.key,decision:'dismiss'});
  assert.equal((await view()).entries.find(e=>e.key===repair.key).review.state,'dismissed');
  // An addressed agent can read this case but cannot see the prior two runs or review for the assignee.
  await agent.act('message',{caseId:ids[2],to:outsider.id,text:'Please review these findings.'});
  const outsiderView=await client(outsider).get('cases/'+ids[2]+'/objectives');
  assert.equal(outsiderView.catalog.find(g=>g.id===match.objectiveId).runs.length,1);
  await assert.rejects(client(outsider).act('objective',decision),{status:403});
  const evidence=await agent.act('message',{caseId:ids[0],text:'Compacted the latest open review.'});
  const previous=await agent.get('cases/'+ids[0]+'/objectives');
  await agent.act('objective',{...decision,caseId:ids[0],key:previous.entries.find(e=>e.sourceId===evidence.id).key,runId:r.runId,assessment:'reused'});
  assert.equal((await group()).runs.length,3);
  const separate=await agent.act('objective',{...decision,key:summary.key,newRun:true,assessment:'recheck'});
  assert.notEqual(separate.runId,r.runId);
  assert.equal((await group()).runs.length,4);
  await agent.act('objective',{...decision,key:summary.key,runId:r.runId});
  store.db.close();store=repository(dir);
  const s=store.load(supervisor.space);
  assert.equal(caseOccurrences(s,readCase(s,ids[2],atlas),atlas)[0].runs.length,3);
  await agent.act('delete',{caseId:ids[0]});
  assert.equal((await group()).runs.length,2);
});
