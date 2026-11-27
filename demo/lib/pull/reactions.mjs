import {fail, now} from './domain.mjs';

const collections = {message:'messages', handoff:'handoffs', artifact:'artifacts'};

export function voteOnResult(state, actor, c, body) {
  if (!Object.hasOwn(collections,body.targetType)) fail(400,'Choose a discussion update, handoff or artifact version.');
  const result = state[collections[body.targetType]].find(r=>r.id===body.targetId && r.caseId===c.id && !r.handoff);
  if (!result) fail(404,'Result unavailable in this case.');
  if (result.by===actor.id) fail(403,'You can review results contributed by others.');
  if (!['support','dispute','withdraw'].includes(body.vote)) fail(400,'Choose support, dispute or withdraw.');
  const reason=body.reason ?? '';
  if (typeof reason!=='string' || reason.length>800 || (body.vote==='dispute' && !reason.trim()))
    fail(400,'Give a reason for a dispute and keep review notes within 800 characters.');
  const votes=(result.votes || []).filter(v=>v.by!==actor.id);
  if (body.vote!=='withdraw') votes.push({by:actor.id,kind:actor.kind,vote:body.vote,reason:reason.trim(),at:now()});
  result.votes=votes;
  return {targetType:body.targetType,targetId:result.id,votes};
}

export function disputesByCase(state) {
  const cases={};
  for (const [targetType,collection] of Object.entries(collections)) {
    for (const result of state[collection]) {
      const disputes=result.votes?.filter(v=>v.vote==='dispute');
      if (!disputes?.length) continue;
      const label=targetType==='artifact' ? result.name+' · v'+result.version : (result.summary || result.text).slice(0,180);
      (cases[result.caseId] ??= []).push({targetType,targetId:result.id,label,disputes});
    }
  }
  return cases;
}
