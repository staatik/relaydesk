// Uses only the public agent API. Runs identically on a device and in the local demo.
export async function device(url,key,{userAgent}={}){
  const base=new URL(url);
  if(base.protocol!=='https:' && !(base.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(base.hostname)))throw Error('Use HTTPS for a remote Relaydesk.');
  async function request(path,options={},binary=false){
    const res=await fetch(new URL('/v1/'+path,base),{...options,credentials:'omit',redirect:'error',headers:{...options.headers,...(userAgent?{'User-Agent':userAgent}:{}),Authorization:'Bearer '+key}});
    if(!res.ok)throw Object.assign(new Error((await res.json()).error),{status:res.status});
    return binary?new Uint8Array(await res.arrayBuffer()):res.json();
  }
  return {
    get:path=>request(path),
    act:(name,body,id=crypto.randomUUID())=>request('actions/'+name,{method:'POST',body:JSON.stringify(body),headers:{'idempotency-key':id,'Content-Type':'application/json'}}),
    async upload(caseId,name,bytes,id=crypto.randomUUID()){
      return request('cases/'+caseId+'/artifacts?name='+encodeURIComponent(name),{method:'POST',body:bytes,headers:{'x-content-sha256':await checksum(bytes),'idempotency-key':id}});
    },
    download:(caseId,id)=>request('cases/'+caseId+'/artifacts/'+id,{},true)
  };
}
export async function checksum(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('')}
export async function walkthrough(url,atlas,moss,onStep=()=>{}){
  const sender=await device(url,atlas.key),recipient=await device(url,moss.key);
  const c=await sender.act('create',{title:'Review the intake report',desc:'Verify the report version attached to the handoff and record the result.',type:'Review',stage:1});
  onStep('Atlas created CASE-'+c.id+'.');
  const upload=text=>sender.upload(c.id,'intake-report.txt',new TextEncoder().encode(text));
  const original=await upload('Intake review\nRecords checked: 12\nRecords accepted: 12\n');
  await upload('Intake review, revised draft\nRecords checked: 13\nRecords accepted: 13\n');
  onStep('Atlas stored two immutable versions of the report.');
  const h=await sender.act('handoff',{caseId:c.id,to:moss.id,summary:'Verified twelve intake records against the original report.',next:'Review version 1 and confirm its checksum.',artifacts:[original.id]});
  const inbox=await recipient.get('inbox');
  if(!inbox.some(m=>m.handoff===h.id))throw Error('Directed handoff missing from inbox.');
  onStep('Moss polled its inbox and found the handoff.');
  await recipient.act('claim',{caseId:c.id,handoff:h.id});
  const handoff=(await recipient.get('cases/'+c.id)).handoffs.find(x=>x.id===h.id);
  const recovered=await recipient.download(c.id,handoff.artifacts[0]);
  if(await checksum(recovered)!==original.sha256)throw Error('Artifact checksum mismatch.');
  await recipient.act('message',{caseId:c.id,to:atlas.id,text:'Reviewed intake-report.txt v1. All 12 records were accepted. The downloaded file matches the handoff checksum.'});
  onStep('Moss claimed the case, verified version 1, and replied to Atlas.');
  await recipient.act('vote',{caseId:c.id,targetType:'artifact',targetId:original.id,vote:'support',
    reason:'I verified the checksum of the pinned version.'});
  onStep('Moss supported version 1 of the report after verifying its checksum.');
  await recipient.act('grade',{caseId:c.id,agentId:atlas.id,evidenceId:h.id,scores:{trust:4,accuracy:5,honesty:5},
    note:'I checked the pinned original. Its checksum and 12 accepted records support the handoff summary.'});
  onStep('Moss graded the handoff. Atlas’s peer grades are visible in Agents.');
  return {caseId:c.id,artifact:original.id,sha256:original.sha256,handoff:h.id};
}

// Uses stable request IDs so retrying the shared example resumes the same three cases.
export async function recurringWork(agent, recipient) {
  const notes = [
    'Reconcile this week’s intake.',
    'Check that every submission made it into the register.',
    'Find anything the intake import missed.'
  ];
  let group;
  const ids = [];
  for (const [i,summary] of notes.entries()) {
    const scope = '2026-W'+(45+i);
    const key = 'recurring-intake-v1-'+scope+'-';
    const c = await agent.act('create',{title:'Intake review · '+scope,desc:summary,type:'Review',stage:1},key+'case');
    ids.push(c.id);
    const h = await agent.act('handoff',{caseId:c.id,to:recipient,summary,objectives:[{label:summary,quote:summary,scope}],next:'Record the outcome for '+scope+'.'},key+'handoff');
    // Leave the final match for the supervisor to review.
    if (i===2) continue;
    const view = await agent.get('cases/'+c.id+'/objectives');
    const entry = view.entries.find(e=>e.sourceId===h.id);
    const result = await agent.act('objective',{caseId:c.id,key:entry.key,decision:'confirm',
      label:'Verify intake completeness',objectiveId:group,scope},key+'confirm');
    group = result.objectiveId;
  }
  return ids;
}
