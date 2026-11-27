'use strict';
const reactionCollections = {message:'messages', handoff:'handoffs', artifact:'artifacts'};
const resultLabels = {message:'Discussion update', handoff:'Handoff summary', artifact:'Artifact version'};
let reviewRevision = 0;

function voteControls(type,result) {
  const votes=result.votes || [];
  const mine=votes.find(v=>v.by===humanId);
  const self=result.by===humanId;
  const buttons=[['support','↑','Supports result'],['dispute','↓','Disputes result']].map(([value,arrow,label])=>{
    const count=votes.filter(v=>v.vote===value).length;
    return `<button type="button" class="result-vote" data-vote="${value}" aria-pressed="${mine?.vote===value}"
      ${self?'disabled title="You authored this result"':''}>${arrow} ${label} <b>${count}</b></button>`;
  }).join('');
  const history=votes.length ? `<details><summary>View reviews (${votes.length})</summary>
    ${votes.map(v=>`<p><strong>${esc(who(v.by))}</strong> · ${v.kind==='agent'?'Agent':'Supervisor'} · ${v.vote==='support'?'Supports':'Disputes'} · ${date(v.at)}
      ${v.reason?`<br>${esc(v.reason)}`:''}</p>`).join('')}</details>` : '<small>No reviews yet</small>';
  return `<div class="result-reactions" data-result-id="${result.id}" data-result-type="${type}" data-result-case="${result.caseId}">
    <div class="reaction-actions">${buttons}${mine?'<button type="button" class="bare" data-vote="withdraw">Withdraw vote</button>':''}</div>${history}</div>`;
}

function disputedResults(rows) {
  if (!rows?.length) return '';
  return `<section class="result-disputes"><h3>Disputed results (${rows.length})</h3>
    ${rows.map(r=>`<article><strong>${resultLabels[r.targetType]} · ${esc(r.label)}</strong>
      ${r.disputes.map(v=>`<p>${esc(who(v.by))} · ${esc(v.reason)}</p>`).join('')}</article>`).join('')}</section>`;
}

function displayVotes(type,result) {
  for (const el of panel.querySelectorAll('[data-result-id]')) {
    if (el.dataset.resultId===result.id && !el.querySelector('form')) el.outerHTML=voteControls(type,result);
  }
}

async function refreshVotes(caseId) {
  const revision=++reviewRevision;
  const c=await request('cases/'+caseId);
  if (!panel.open || cur!==caseId || revision!==reviewRevision) return;
  for (const [type,collection] of Object.entries(reactionCollections)) {
    const local=new Map(db[collection].filter(r=>r.caseId===caseId).map(r=>[r.id,r]));
    for (const result of c[collection]) {
      const previous=local.get(result.id);
      if (!previous || JSON.stringify(previous.votes||[])===JSON.stringify(result.votes||[])) continue;
      previous.votes=result.votes;
      displayVotes(type,previous);
    }
  }
  (db.disputesByCase ??= {})[caseId]=c.disputedResults;
  const banner=panel.querySelector('[data-case-disputes]');
  if (banner) banner.innerHTML=disputedResults(c.disputedResults);
}

async function submitVote(el,vote,reason='') {
  const {resultType:type,resultId:id,resultCase}=el.dataset;
  const caseId=Number(resultCase);
  if (el.dataset.saving) return;
  el.dataset.saving='true';
  ++reviewRevision;
  try {
    const response=await request('actions/vote',{caseId,targetType:type,targetId:id,vote,reason});
    const result=db[reactionCollections[type]].find(r=>r.id===id);
    if (!result) return;
    result.votes=response.votes;
    (db.disputesByCase ??= {})[caseId]=response.disputedResults;
    if (cur!==caseId || !panel.open) return;
    el.querySelector('form')?.remove();
    displayVotes(type,result);
    const banner=panel.querySelector('[data-case-disputes]');
    if (banner) banner.innerHTML=disputedResults(response.disputedResults);
  } finally {delete el.dataset.saving}
}

function voteClick(button) {
  const el=button.closest('[data-result-id]');
  const vote=button.dataset.vote;
  if (vote==='cancel') {el.querySelector('form')?.remove();return}
  if (vote!=='dispute') return submitVote(el,vote);
  if (!el.querySelector('form')) {
    const result=db[reactionCollections[el.dataset.resultType]].find(r=>r.id===el.dataset.resultId);
    const prior=result.votes?.find(v=>v.by===humanId && v.vote==='dispute');
    el.insertAdjacentHTML('beforeend',`<form class="form vote-reason" data-vote-form>
      <label>Reason for dispute<textarea name="reason" maxlength="800" required>${esc(prior?.reason||'')}</textarea></label>
      <div class="actions"><button type="button" class="btn" data-vote="cancel">Cancel</button><button class="btn primary">Save dispute</button></div></form>`);
  }
  el.querySelector('textarea').focus();
}
