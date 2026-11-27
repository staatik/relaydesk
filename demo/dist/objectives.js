'use strict';
let objectiveRequest = 0;
let objectivePage;

const workAssessments = [['','Unassessed'],['repeated','Repeated work'],['recheck','Intentional recheck'],['reused','Reused prior work']];
function runSummary(group) {
  const cases = new Set(group.runs.flatMap(run => run.evidence.map(e => e.caseId)));
  return group.runs.length + (group.runs.length === 1 ? ' run' : ' runs') + ' across ' +
    cases.size + (cases.size === 1 ? ' case' : ' cases');
}

function sourceLink(e) {
  const attr = ['Handoff summary','Next step'].includes(e.kind) ? 'data-handoffcase' : 'data-case';
  return `<button class="bare" ${attr}="${e.caseId}">CASE-${e.caseId}</button>`;
}

function objectiveHistory(group) {
  return `<details class="objective-history"><summary><strong>${esc(group.label)}</strong>
    <span class="sub">${runSummary(group)}</span></summary>
    ${group.runs.map(run => `<section><strong>${esc(run.scope || 'Unscoped run')}</strong>
      ${run.evidence.map(e => `<p>${sourceLink(e)}
        ${esc(e.kind)} · ${esc(who(e.by))}${e.assessment ? ' · '+esc(workAssessments.find(([v])=>v===e.assessment)?.[1]) : ''}<br>“${esc(e.quote)}”</p>`).join('')}</section>`).join('')}</details>`;
}

function objectiveCard(entry, editable) {
  const r = entry.review;
  const title = r?.label || entry.label;
  const status = r?.state === 'confirmed' ? 'Confirmed' : r?.state === 'dismissed' ? 'Dismissed' : 'Suggested';
  return `<article class="objective-card">
    <div class="assign"><span class="code">${esc(entry.kind)}</span><span class="chip push">${status}</span></div>
    <h3>${esc(title)}</h3><blockquote>${esc(entry.quote)}</blockquote>
    <p class="sub">${esc(who(entry.by))}${entry.at ? ' · '+date(entry.at) : ''}${r ? ' · Reviewed by '+esc(who(r.reviewedBy)) : ''}</p>
    ${entry.matches.map(m => `<div class="objective-match"><strong>${esc(m.reason)}</strong>
      ${sourceLink(m)}
      <div>${esc(m.label)}</div><small>${esc(m.kind)} · “${esc(m.quote)}”</small></div>`).join('')}
    ${editable ? `<div class="tools"><button class="btn" data-review-objective="${entry.key}">${r ? 'Change decision' : 'Review objective'}</button>
      ${r?.state === 'dismissed' ? '' : `<button class="bare" data-dismiss-objective="${entry.key}">Dismiss</button>`}</div>` : ''}
  </article>`;
}

async function loadObjectives(caseId, offset=0) {
  const serial = ++objectiveRequest;
  const host = panel.querySelector('#case-objectives');
  if (!host) return;
  host.textContent = 'Finding objectives…';
  try {
    const data = await request('cases/'+caseId+'/objectives?offset='+offset);
    if (serial !== objectiveRequest || !host.isConnected || !panel.open) return;
    objectivePage = data;
    const groups = data.catalog.filter(g => g.runs.some(r => r.evidence.some(e => e.caseId === caseId)));
    const editable = ag(cs(caseId).agent).owner === humanId;
    host.innerHTML = (groups.length ? '<h3>Confirmed objectives</h3>'+groups.map(objectiveHistory).join('') : '') +
      '<h3>Source passages</h3><p class="sub">Confirm the objective and the run each passage describes.</p>'+
      data.entries.map(e=>objectiveCard(e,editable)).join('')+
      `<div class="tools">${offset ? `<button class="btn" data-objective-offset="${Math.max(0,offset-20)}">Previous</button>` : ''}
        ${offset+data.entries.length<data.total ? `<button class="btn" data-objective-offset="${offset+20}">More passages</button>` : ''}</div>`;
  } catch (error) {
    if (host.isConnected) host.textContent = error.message;
  }
}

function objectiveEditor(key) {
  const entry = objectivePage.entries.find(e => e.key === key);
  const r = entry.review;
  const best = entry.matches[0];
  const target = r?.objectiveId || best?.objectiveId || '';
  dialog('Review objective', `<form class="form" id="objectiveform" data-key="${key}">
    <blockquote>${esc(entry.quote)}</blockquote>
    <label>Objective<select name="objectiveId">${opts([['','Create a new objective'], ...objectivePage.catalog.map(g=>[g.id,g.label])],target)}</select></label>
    <label id="objective-name">Objective name<input class="field" name="label" required maxlength="160" value="${esc(r?.label || best?.label || entry.label)}"></label>
    <label>Occurrence<select name="run"></select></label>
    <label id="objective-scope">Reporting period or work item<input class="field" name="scope" maxlength="120" placeholder="e.g. 2026-W47" value="${esc(r?.scope || entry.scope)}"></label>
    <label>Work assessment<select name="assessment">${opts(workAssessments,r?.assessment)}</select></label>
    <div class="actions"><button type="button" class="btn" data-tab="Objectives">Cancel</button><button class="btn primary">Confirm objective</button></div></form>`);
  setObjectiveRuns(r?.runId);
}

function setObjectiveRuns(selected) {
  const f = panel.querySelector('#objectiveform');
  const group = objectivePage.catalog.find(g=>g.id===f.elements.objectiveId.value);
  f.querySelector('#objective-name').hidden = !!group;
  f.elements.label.disabled = !!group;
  const options = [['','Use this case and reporting period'],['new','Start a separate run']];
  for (const run of group?.runs || []) {
    const ids = [...new Set(run.evidence.map(e=>'CASE-'+e.caseId))].join(', ');
    options.push([run.id,(run.scope || 'Unscoped run')+' · '+ids+' · '+run.id.slice(0,6)]);
  }
  f.elements.run.innerHTML=opts(options,selected || '');
  setObjectiveScope(f);
}
function setObjectiveScope(f) {
  const existing = !!f.elements.run.value && f.elements.run.value !== 'new';
  f.querySelector('#objective-scope').hidden = existing;
  f.elements.scope.disabled = existing;
}
