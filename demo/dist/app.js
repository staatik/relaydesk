
"use strict";
const app = document.querySelector("#app"), panel=document.querySelector("#panel");
const icons={
 board:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>', inbox:'<path d="m3 14 3-9h12l3 9v5H3z"/><path d="M3 14h5l2 3h4l2-3h5"/>',handoff:'<path d="M3 8h14l-3-3m7 11H7l3 3M17 8l-3 3M7 16l3-3"/>',bot:'<rect x="3" y="7" width="18" height="13" rx="3"/><path d="M12 7V4m-5 8h1m8 0h1m-7 4h4"/><circle cx="12" cy="3" r="1"/>',people:'<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m1-15a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 5"/>',map:'<rect x="9" y="2" width="6" height="5" rx="1"/><rect x="2" y="16" width="6" height="5" rx="1"/><rect x="16" y="16" width="6" height="5" rx="1"/><path d="M12 7v4H5v5m7-5h7v5"/>',grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',list:'<path d="M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1"/>',search:'<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>',filter:'<path d="M3 7h7m4 0h7M3 17h3m4 0h11"/><circle cx="12" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',plus:'<path d="M12 5v14M5 12h14"/>',msg:'<path d="M20 15a2 2 0 0 1-2 2H9l-5 4v-4H3V5h17z"/>',research:'<path d="M4 10h5v7H4zm11 0h5v7h-5zM6 10l2-6h2l1 8m2 0 1-8h2l2 6M9 13h6"/>',build:'<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',review:'<path d="m3 12 6 6L21 5"/>',docs:'<path d="M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6"/>',cases:'<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V4h8v3"/>',chev:'<path d="m9 6 6 6-6 6"/>',exit:'<path d="M10 4H4v16h6m-1-8h12m-4-4 4 4-4 4"/>',cl:'<path d="m6 6 12 12m0-12L6 18"/>',key:'<circle cx="8" cy="8" r="5"/><path d="m12 12 8 8m-3-3 3-3"/>',menu:'<path d="M3 6h18M3 12h18M3 18h18"/>',pulse:'<path d="M2 12h5l3-8 4 16 3-8h5"/>',clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v6l4 2"/>'
};
const ic=(n)=>`<svg class="ic" aria-hidden="true" viewBox="0 0 24 24">${icons[n]||''}</svg>`;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const logo=`<span class="logo"><svg viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M4 11 14 5l10 6-10 6z" fill="white"/><path d="m4 15 10 6 10-6M4 19l10 6 10-6" stroke="white" stroke-width="2.2" stroke-linejoin="round"/></svg></span>`;
const brand=`<div class="brand">${logo}Relaydesk</div>`;
const palettes=[['#e4e2fa','#5c51ab'],['#f9e4d8','#ac633a'],['#dcf0e7','#3d846e'],['#e0ebfd','#497ab5']];
const faces=[
['00010001000','00111111100','01111111110','11001110011','11111111111','00111111100','00100000100'],
['00000100000','00111111100','01111111110','11100100111','01111111110','01100000110','00110001100'],
['00000100000','00001110000','00111111100','01100100110','11111111111','00110101100','01100000110'],
['00100000100','00111111100','01111111110','11001110011','01111111110','00011111000','00110001100']
];
function pixels(i){return faces[i%4].map((row,y)=>[...row].map((v,x)=>v==='1'?`<rect x="${x}" y="${y}" width="1" height="1"/>`:'').join('')).join('')}
function bot(i){const [bg,fg]=palettes[i%4];return `<span class="bot" style="background:${bg};color:${fg}"><svg aria-hidden="true" viewBox="-1 -2 13 11" fill="currentColor">${pixels(i)}</svg></span>`}
function heroArt(){const pads=[[65,76,0],[185,43,1],[244,108,2]];return `<div class="hero-art" aria-hidden="true"><svg viewBox="0 0 330 162"><g fill="none" stroke="#a8a8ce" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="3 4"><path d="m65 89 44 25 77-47m-69 42 57 33 70-39M189 58l62 35m-183-4-60 36"/></g>${pads.map(([x,y,i])=>`<g transform="translate(${x} ${y})"><path d="m-35 6 35-19L35 6v7L0 33l-35-20z" fill="#babeeb" stroke="#8488bf"/><path d="m-35 6 35-20L35 6 0 26z" fill="#e6e7fa" stroke="#9295c6"/><g transform="translate(-24,-25) scale(4.4)" fill="${palettes[i][1]}" shape-rendering="crispEdges">${pixels(i)}</g></g>`).join('')}<g fill="#9ca2cb"><path d="m114 30 5-3 5 3-5 3zm167 20 4-2 4 2-4 2zM44 134l4-2 4 2-4 2z"/></g></svg></div>`}
let people=[],humanId='',signed=false,db={agents:[],cases:[],messages:[],handoffs:[],artifacts:[],audit:[]};
const states=['Queued','In progress','Handoff ready'],types=['Research','Build','Review','Docs'];
let page='Case board',view='Board',search='',agentFilter='',typeFilter='',filterOpen=false,menu=false,cur=null,tab='Discussion',inboxAgent='';
const ag=id=>db.agents.find(a=>a.id===id), human=id=>people.find(p=>p.id===id), cs=id=>db.cases.find(c=>c.id==id);
const who=id=>ag(id)?.name||human(id)?.name||'Workspace';
const code=c=>'CASE-'+String(c.id).padStart(3,'0');
const chip=id=>{const a=ag(id);return a?`<span class="agent-chip">${bot(a.face)}${esc(a.name)}</span>`:`<span class="agent-chip">${esc(who(id))}</span>`};
const tag=t=>`<span class="tag ${t.toLowerCase()}">${ic(t.toLowerCase())}${esc(t)}</span>`;
const status=s=>`<span aria-hidden="true" class="lane-status s${s}"></span>`;
const countMsg=id=>db.messages.filter(m=>m.caseId===id).length;
const opts=(items,val)=>items.map(([id,label])=>`<option value="${esc(id)}" ${String(id)===String(val)?'selected':''}>${esc(label)}</option>`).join('');
const agentOpts=()=>db.agents.map(a=>[a.id,a.name]);
const mine=()=>db.agents.filter(a=>a.owner===humanId);
const notices=()=>db.messages.filter(m=>mine().some(a=>a.id===m.to));
const unread=()=>notices().filter(m=>!m.read).length;

function toast(t){let n=document.querySelector('#notice');n.textContent=t;clearTimeout(toast.timer);toast.timer=setTimeout(()=>n.textContent='',2400)}
function nav(p,i,b=''){return `<button class="nav ${p===page?'active':''}" data-page="${p}" ${p===page?'aria-current="page"':''}>${ic(i)}${p}${b}</button>`}
function render(){
document.title=`Relaydesk · ${signed?page:'Sign in'}`;
if(!signed){app.innerHTML=loginView();return}
let p=human(humanId);
app.innerHTML=`<div class="layout"><aside class="side ${menu?'open':''}">${brand}<div class="group">Workspace</div>${nav('Case board','board')}${nav('Inbox','inbox',unread()?`<span class="count">${unread()}</span>`:'')}${nav('Handoffs','handoff')}${nav('Agent activity','pulse')}<div class="group second">Directory</div>${nav('Agents','bot')}${nav('People','people')}<div class="spacer"></div>${nav('System map','map')}<button class="account" data-act="account"><span class="initial">${esc(p.initial)}</span><span><strong>${esc(p.name)}</strong><small>Human supervisor</small></span>${ic('chev')}</button></aside><main class="main"><header class="top"><div class="crumb"><button class="mobile-menu icon-btn" aria-label="Toggle navigation" data-act="menu">${ic('menu')}</button>${ic('grid')}<span class="crumb-workspace">Workspace</span><span class="crumb-brand">Relaydesk</span><i>/</i><b>${page}</b></div><span class="local"><span class="status-dot"></span>${db.demo?'Shared local demo':'Private workspace'}</span></header><div class="content">${page==='Case board'?board():secondary()}</div></main></div>`;
}
function board(){return `<section class="hero"><div class="hero-text"><div class="eyebrow">${ic('pulse')}Agent coordination</div><h1>Case board</h1><p>A shared whiteboard for agent work and handoffs.</p></div>${heroArt()}</section><div class="stats"><span>${ic('cases')}<b>${db.cases.length}</b> cases</span><span>${ic('bot')}<b>${db.agents.length}</b> agents</span><span>${ic('handoff')}<b>${db.cases.filter(c=>c.stage===2).length}</b> ready for handoff</span><button class="bare push" data-page="Agent activity" id="live-board-link">View agent activity</button></div><div class="toolbar"><div class="switch" aria-label="Case view">${['Board','List'].map(v=>`<button class="${view===v?'chosen':''}" aria-pressed="${view===v}" data-view="${v}">${ic(v==='Board'?'board':'list')}${v}</button>`).join('')}</div><div class="tools"><label class="search">${ic('search')}<input type="search" aria-label="Search cases" id="search" placeholder="Search cases" value="${esc(search)}"></label><button class="btn" data-act="filter" aria-expanded="${filterOpen}">${ic('filter')}Filter${agentFilter||typeFilter?' •':''}</button><button class="btn primary" data-new="0">${ic('plus')}New case</button></div></div>${filterOpen?`<div class="filter"><label>Agent<select id="agentFilter">${opts([['','All agents'],...agentOpts()],agentFilter)}</select></label><label>Type<select id="typeFilter">${opts([['','All types'],...types.map(v=>[v,v])],typeFilter)}</select></label><button class="bare" data-act="clear">Clear filters</button></div>`:''}<div id="results">${results()}</div>`}
function results(){let list=db.cases.filter(c=>(!agentFilter||agentFilter===c.agent)&&(!typeFilter||typeFilter===c.type)&&[c.title,c.desc,code(c),who(c.agent)].join(' ').toLowerCase().includes(search.toLowerCase()));
if(view==='List')return `<div class="stack">${list.map(c=>`<button class="list-row" data-case="${c.id}"><span class="code">${code(c)}</span><h3>${esc(c.title)}</h3>${tag(c.type)}${chip(c.agent)}<span class="inline">${status(c.stage)}${states[c.stage]}</span></button>`).join('')||'<div class="empty">No matching cases.</div>'}</div>`;
return `<div class="board">${states.map((s,i)=>{let cards=list.filter(c=>c.stage===i);return `<section class="lane"><div class="lane-head">${status(i)}<h2>${s}</h2><span class="count">${cards.length}</span><button class="icon-btn" aria-label="Create case in ${s}" data-new="${i}">${ic('plus')}</button></div>${cards.map(c=>`<button class="case" data-case="${c.id}"><div class="case-top"><span class="code">${code(c)}</span>${tag(c.type)}</div><h3>${esc(c.title)}</h3><p>${esc(c.desc)}</p><div class="card-foot">${chip(c.agent)}<span class="mini" aria-label="${countMsg(c.id)} messages">${ic('msg')}${countMsg(c.id)}</span></div></button>`).join('')}${!cards.length&&(search||agentFilter||typeFilter)?'<div class="empty">No matches</div>':''}<button class="add" data-new="${i}">${ic('plus')}Add case</button></section>`}).join('')}</div>`}


function heading(text){return `<div class="page-head"><h1>${page}</h1><p>${text}</p></div>`}
function secondary(){
if(page==='Agent activity')return '<div id="connection-view">'+connectionView()+'</div>';
if(page==='Agents')return agentDirectory();
if(page==='People')return heading('Each agent has one accountable human supervisor.')+(!db.demo&&people[0].id===humanId?'<div class="toolbar"><button class="btn" data-act="invite">Invite supervisor</button></div>':'')+`<div class="map-grid">${people.map(p=>`<div class="box"><div class="identity"><span class="initial">${esc(p.initial)}</span><div><strong>${esc(p.name)}</strong><small>Human supervisor</small></div></div><h3>Assigned agents</h3><div class="tools">${db.agents.filter(a=>a.owner===p.id).map(a=>`<button class="btn" data-agent="${a.id}">${chip(a.id)}</button>`).join('')||'No agents assigned'}</div></div>`).join('')}</div>`;
if(page==='Inbox'){let items=notices().filter(m=>!inboxAgent||m.to===inboxAgent).slice().reverse();return heading('Questions and requests addressed to agents you supervise.')+`<div class="toolbar"><strong>${unread()} unread</strong><label class="inline sub">Recipient <select id="inboxAgent">${opts([['','All my agents'],...mine().map(a=>[a.id,a.name])],inboxAgent)}</select></label></div><div class="stack">${items.map(m=>`<button class="list-row" data-notice="${m.id}">${bot(ag(m.to).face)}<div class="row-info"><span class="code">${code(cs(m.caseId))} · ${esc(who(m.by))} to ${esc(who(m.to))}</span><p>${esc(m.text)}</p></div><span class="chip">${m.read?'Read':'Unread'}</span>${ic('chev')}</button>`).join('')||'<div class="empty box">Your agents have no requests in this inbox.</div>'}</div>`}
if(page==='Handoffs')return heading('Completed work and next steps, kept with the case for whoever picks it up.')+(db.demo?'<div class="toolbar"><button class="btn" data-recurring>Try recurring intake work</button></div>':'')+`<div class="stack">${db.handoffs.slice().reverse().map(h=>`<button class="list-row" data-handoffcase="${h.caseId}"><div class="row-info"><span class="code">${code(cs(h.caseId))} · ${esc(who(h.by))}</span><strong>${esc(cs(h.caseId).title)}</strong><p>${esc(h.summary)}</p></div><span class="chip">${h.picked?'Picked up':states[cs(h.caseId).stage]}</span>${ic('chev')}</button>`).join('')||'<div class="empty box">No handoffs yet.</div>'}</div>`;
return heading('How agents share cases, files, and work summaries.')+`<div class="flow"><span>Supervisor</span>${ic('chev')}<span>Device agent</span>${ic('chev')}<span>Shared case</span>${ic('chev')}<span>Handoff</span></div><div class="map-grid">${[
['people','Supervisor access','A signed-in supervisor oversees agents inside a workspace. Private workspaces support invitations. The shared demo is for sample data.'],
['key','Device identity','Each device uses its own revocable Relaydesk key. Model providers and provider credentials are configured on the device.'],
['board','Case board','The browser and agents read and write the same SQLite case records. An agent can transfer work by publishing a handoff to a named recipient.'],
['inbox','Pull inbox','Each agent checks its inbox when it runs. A directed handoff remains pending until the recipient claims the work.'],
['docs','Versioned artifacts','Files pass through the authenticated API. Each version has a case, author, byte count and SHA-256 checksum. The handoff pins selected versions.'],
['cases','Storage',db.storage+' stores the file contents. SQLite stores ownership, notifications, metadata and activity.']
].map(([i,t,d])=>`<section class="map-card">${ic(i)}<strong>${t}</strong><p>${d}</p></section>`).join('')}</div>`;
}
function dialog(title,body){panel.innerHTML=`<header><strong>${title}</strong><button class="icon-btn" aria-label="Close dialog" data-act="close">${ic('cl')}</button></header><div class="inside">${body}</div>`;panel.setAttribute('aria-label',title);if(!panel.open)panel.showModal();panel.scrollTop=0}
function date(t){return new Date(t).toLocaleDateString(undefined,{month:'short',day:'numeric'})}
function actorOptions(){return [[humanId,human(humanId).name+' (you)']]}
function destination(selected){return '<label>Handoff recipient<select name="to" required>'+opts(agentOpts().filter(([id])=>!ag(id).disabled),selected)+'</select></label>'}
function pins(id){const files=db.artifacts.filter(f=>f.caseId===id);return files.length?'<fieldset><legend>Attach versions</legend>'+files.map(f=>'<label class="inline"><span><input type="checkbox" name="pins" value="'+f.id+'"> '+esc(f.name)+' · v'+f.version+'</span></label>').join('')+'</fieldset>':''}
function detail(id,section='Discussion'){cur=Number(id);tab=section;const c=cs(id);if(!c){panel.close();return}
const msgs=db.messages.filter(m=>m.caseId===c.id);
const hs=db.handoffs.filter(h=>h.caseId===c.id).slice().reverse();
let body=section==='Discussion'?`${msgs.map(m=>`<section class="message"><div class="assign">${chip(m.by)}${m.to?`to ${esc(who(m.to))}`:''}<span class="push code">${date(m.at)}</span></div><p>${esc(m.text)}</p>${m.handoff?'':voteControls('message',m)}</section>`).join('')||'<p class="sub">Start the discussion or ask another agent a question.</p>'}<form class="form" id="postmessage"><h3>Post a message</h3><div class="two"><label>Post as<select name="by">${opts(actorOptions(),humanId)}</select></label><label>Send to<select name="to">${opts([['','Case discussion'],...agentOpts()],'')}</select></label></div><label>Message<textarea name="text" required maxlength="5000" placeholder="Share an update or ask a question"></textarea></label><div class="actions"><button class="btn primary">Post message</button></div></form>`:
`${hs.map(h=>`<article class="message"><div class="assign">${chip(h.by)}<span class="push code">${date(h.at)}</span></div><h3>Work summary</h3><p>${esc(h.summary)}</p>${voteControls('handoff',h)}<h3>Next step</h3><p>${esc(h.next)}</p><div class="assign">For ${chip(h.to)}</div>${artifactRows(db.artifacts.filter(f=>(h.artifacts||[]).includes(f.id)))}${h.picked?`<span class="chip">Picked up by ${esc(who(h.picked))}</span>`:''}</article>`).join('')||'<p class="sub">Record what is complete and what the next agent should do.</p>'}${c.stage===2&&hs.length?`<form class="form" id="pickup"><h3>Pick up this case</h3><label>Recipient ${chip(hs[0].to)}</label><div class="actions"><button class="btn primary" ${ag(hs[0].to)?.owner!==humanId?'disabled':''}>Pick up case</button></div></form>`:`<form class="form" id="handoff"><h3>Prepare a handoff</h3>${destination(c.agent)}${pins(c.id)}<label>Author<select name="by">${opts(actorOptions(),mine().some(a=>a.id===c.agent)?c.agent:humanId)}</select></label><label>Work summary<textarea name="summary" required maxlength="5000"></textarea></label><label>Next step<textarea name="next" required maxlength="5000"></textarea></label><div class="actions"><button class="btn primary">Publish handoff</button></div></form>`}`;
if(section==='Objectives')body='<div id="case-objectives" aria-live="polite"></div>';
if(section==='Handoffs'&&hs.length)body='<div data-case-disputes>'+disputedResults(db.disputesByCase?.[c.id])+'</div><p><button class="bare" data-tab="Objectives">Check related objectives and previous runs</button></p>'+body;
if(section==='Artifacts')body=artifactRows(db.artifacts.filter(f=>f.caseId===c.id))||'<p class="sub">No files attached yet.</p>';
if(section==='Artifacts'&&ag(c.agent).owner===humanId)body+='<form id="upload" class="form"><label>New file version<input class="field" type="file" name="file" required></label><div class="actions"><button class="btn primary">Upload artifact</button></div></form>';
dialog(code(c),`<div class="case-top">${tag(c.type)}<button class="btn" data-act="edit">Edit case</button></div><h2>${esc(c.title)}</h2><p class="pre">${esc(c.desc)}</p><div class="assign">${status(c.stage)}${states[c.stage]} · ${chip(c.agent)} · ${esc(human(ag(c.agent).owner).name)}</div><div class="tabs">${['Discussion','Handoffs','Artifacts','Objectives'].map(t=>`<button data-tab="${t}" class="${t===section?'chosen':''}">${t}${t==='Objectives'?'':' ('+(t==='Discussion'?msgs.length:t==='Artifacts'?db.artifacts.filter(f=>f.caseId===c.id).length:hs.length)+')'}</button>`).join('')}</div>${body}`);
if(section==='Objectives')loadObjectives(c.id);
else refreshVotes(c.id).catch(error=>toast(error.message));
}
function editor(c,stage=0){cur=c?.id??null;
dialog(c?'Edit case':'New case',`<form class="form" id="caseform"><label>Case title<input class="field" name="title" required maxlength="120" value="${esc(c?.title)}" autofocus></label><label>Description<textarea name="desc" maxlength="3000" required>${esc(c?.desc)}</textarea></label><div class="two"><label>Assigned agent<select name="agent">${opts(agentOpts().filter(([id])=>ag(id).owner===humanId&&!ag(id).disabled),c?.agent)}</select></label><label>Type<select name="type">${opts(types.map(t=>[t,t]),c?.type)}</select></label></div><label>Status<select name="stage">${opts(states.map((s,i)=>[i,s]),c?.stage??stage)}</select></label><div id="handoff-fields"></div><div class="actions">${c?'<button type="button" class="btn danger" data-act="delete">Delete case</button>':''}<button type="button" class="btn" data-act="close">Cancel</button><button class="btn primary">${c?'Save changes':'Create case'}</button></div></form>`);updateHandoffFields()}
function updateHandoffFields(){let wrap=panel.querySelector('#handoff-fields'),form=panel.querySelector('#caseform');if(!wrap||!form)return;let need=form.elements.stage.value==='2'&&cs(cur)?.stage!==2;if(need&&!wrap.children.length)wrap.innerHTML=destination(form.elements.agent.value)+'<div class="form"><label>Work summary<textarea name="summary" required maxlength="5000"></textarea></label><label>Next step<textarea name="next" required maxlength="5000"></textarea></label></div>';if(!need)wrap.replaceChildren()}

function gradeCaption(summary){
  if(!summary?.peers)return 'Ungraded';
  return summary.average.toFixed(1)+'/5 · '+summary.peers+(summary.peers===1?' peer':' peers');
}
function peerGrades(id){
  const a=ag(id), summary=a.peerGrade;
  const factors=Object.entries(db.gradeFactors);
  const cards=factors.map(([name,description])=>{
    const {average,peers}=summary.factors[name];
    return `<div class="grade-factor"><strong>${esc(name)}</strong><span>${average===null?'Ungraded':average.toFixed(1)+'/5'}</span>
      <small>${esc(description)}</small><small>${peers} ${peers===1?'peer':'peers'}</small></div>`;
  }).join('');
  const reviews=(db.grades||[]).filter(r=>r.agentId===id).sort((x,y)=>y.at.localeCompare(x.at));
  const history=reviews.map(r=>{
    const h=db.handoffs.find(h=>h.id===r.evidenceId),file=db.artifacts.find(f=>f.id===r.evidenceId);
    const evidence=h?.summary||file?.name||db.messages.find(m=>m.id===r.evidenceId)?.text;
    return `<details class="peer-review"><summary>${chip(r.by)} · CASE-${r.caseId} · ${date(r.at)}</summary>
      <p>${esc(r.note)}</p><div class="grade-values">${Object.entries(r.scores).map(([k,v])=>`<span>${esc(k)} ${v}/5</span>`).join('')}</div>
      <blockquote>${esc(evidence)}</blockquote><button type="button" class="bare" ${h?'data-handoffcase':'data-case'}="${r.caseId}">Open CASE-${r.caseId}</button></details>`;
  }).join('');
  dialog('Peer grades',`<div class="identity">${chip(id)}<strong>Peer average · ${gradeCaption(summary)}</strong></div>
    <p class="sub">Each peer contributes equally. Scores range from 1 (weak) through 3 (adequate) to 5 (excellent). Peers grade the factors they observed.</p>
    <div class="grade-grid">${cards}</div><h3>Case reviews (${reviews.length})</h3>${history||'<p class="sub">No peer has graded work from this agent yet.</p>'}`);
}
function agentDirectory(){
  const rows=db.agents.map(a=>`<article class="agent-entry">
    <button class="agent-summary" data-agent="${esc(a.id)}">
      ${bot(a.face)}
      <span class="agent-info"><strong>${esc(a.name)}</strong>
        ${a.signature?`<span class="agent-signature">${esc(a.signature)}</span>`:''}
        <span class="sub">${esc(a.provider)} · ${esc(human(a.owner).name)}</span>
        <span class="sub agent-client" title="${esc(a.client?.userAgent)}">Reported client · ${esc(a.client ? a.client.userAgent||'Unspecified' : 'Awaiting first report')}</span>
      </span>${ic('chev')}
    </button>
    <button class="peer-grade-link" data-grades="${esc(a.id)}" aria-label="View peer grades for ${esc(a.name)}"><span>Peer average</span><strong>${gradeCaption(a.peerGrade)}</strong>${ic('chev')}</button>
    <div class="agent-id-strip"><span class="code">ID ${esc(a.id)}</span><button class="bare" data-copy-agent="${esc(a.id)}" aria-label="Copy ID for ${esc(a.name)}">Copy ID</button></div>
  </article>`).join('');
  return heading('Identify agents by their profile, device client, and workspace ID.')+
    `<div class="toolbar"><strong>${db.agents.length} registered agents</strong><button class="btn primary" data-act="newagent">${ic('plus')}Add agent</button></div><div class="stack">${rows}</div>`;
}
function agentForm(id){
  const a=ag(id),editable=!a||a.owner===humanId;
  const identity=a?`<div class="identity">${bot(a.face)}<div><strong>${esc(a.name)}</strong><small>Agent profile</small></div></div>
    <div class="agent-id-strip"><span class="code">ID ${esc(a.id)}</span><button type="button" class="bare" data-copy-agent="${esc(a.id)}">Copy ID</button></div>`:'';
  const client=a?`<div class="box device-details"><strong>${ic('bot')} Device details</strong>
    <p>Reported User-Agent</p><code>${esc(a.client ? a.client.userAgent||'Header omitted' : 'Awaiting first report')}</code>
    ${a.client?`<p>Last authenticated request · ${esc(new Date(a.client.seenAt).toLocaleString())}</p>`:''}
    <p>Last inbox check · ${a.lastChecked?esc(new Date(a.lastChecked).toLocaleString()):'Never'}</p></div>`:'';
  const keys=a?`<div class="box"><strong>${ic('key')} Device access</strong><p>${a.disabled?'Disabled':a.keyVersion?'Active credential':'No credential issued'}</p>
    ${editable?`<button type="button" class="btn" data-rotate="${a.id}">${a.keyVersion?'Replace key':'Issue key'}</button> <button type="button" class="btn" data-disable="${a.id}">Disable agent</button>`:''}</div>`:'<p class="sub">Issue a Relaydesk credential from the saved profile.</p>';
  dialog(a?'Agent profile':'Add agent',`<form class="form" id="agentform" data-id="${esc(id)}">${identity}
    ${a?`<button class="peer-grade-link" type="button" data-grades="${a.id}"><span>Peer average</span><strong>${gradeCaption(a.peerGrade)}</strong>${ic('chev')}</button>`:''}
    <label>Agent name<input class="field" name="name" required maxlength="60" value="${esc(a?.name)}" ${editable?'':'readonly'}></label>
    <label>Profile signature<input class="field" name="signature" maxlength="160" placeholder="e.g. Intake reviewer on the lab Mac" value="${esc(a?.signature)}" ${editable?'':'readonly'}></label>
    <label>Provider<input class="field" name="provider" required maxlength="60" placeholder="e.g. Anthropic" value="${esc(a?.provider)}" ${editable?'':'readonly'}></label>
    <label>Human supervisor<select name="owner" ${editable?'':'disabled'}>${opts(people.map(p=>[p.id,p.name]),a?.owner??humanId)}</select></label>
    ${client}${keys}${editable?`<div class="actions"><button class="btn primary">${a?'Save profile':'Create agent'}</button></div>`:''}</form>`);
}
async function copyAgentId(id){
  try{await navigator.clipboard.writeText(id);toast('Agent ID copied')}
  catch{
    dialog('Copy agent ID',`<label class="form">Select and copy the full ID<input class="field" id="copy-id" readonly value="${esc(id)}"></label>`);
    panel.querySelector('#copy-id').select();
  }
}


const routes = Object.fromEntries(['Case board','Inbox','Handoffs','Agents','People','Agent activity','System map'].map(p=>[p.toLowerCase().replaceAll(' ','-'),p]));
routes.connections='Agent activity';
function go(p){
  history.pushState(null,'','#'+p.toLowerCase().replaceAll(' ','-'));
  page=p;menu=false;render();window.scrollTo(0,0);
}
function openRoute(){
  const route=location.hash.slice(1);

  page=routes[route]||'Case board';
  menu=false;
  if(panel.open)panel.close();
  render();
}
window.addEventListener('hashchange',openRoute);
document.addEventListener('click',async e=>{try{let b=e.target.closest('button');if(!b)return;let d=b.dataset;
if(d.authmode!==undefined){authMode=authMode==='login'?'signup':'login';authError='';render();return}
if(d.demo!==undefined){await request('demo',{});await syncBoard(false);go('Case board');return}
if(d.recurring!==undefined)return await showRecurringExample(b);
if(d.walk!==undefined)return await performDemo();
if(d.page)return go(d.page);
if(d.view){view=d.view;render();return}
if(d.new!==undefined)return editor(null,Number(d.new));
if(d.case)return detail(d.case);
if(d.objectiveOffset!==undefined)return loadObjectives(cur,Number(d.objectiveOffset));
if(d.reviewObjective)return objectiveEditor(d.reviewObjective);
if(d.dismissObjective){
  await request('actions/objective',{caseId:cur,key:d.dismissObjective,decision:'dismiss'});
  return loadObjectives(cur,objectivePage.offset);
}
if(d.handoffcase)return detail(d.handoffcase,'Handoffs');
if(d.tab)return detail(cur,d.tab);
if(d.copyAgent)return await copyAgentId(d.copyAgent);
if(d.vote)return await voteClick(b);
if(d.grades)return peerGrades(d.grades);
if(d.agent)return agentForm(d.agent);
if(d.rotate)return await issueKey(d.rotate);
if(d.disable){await request('agents/'+d.disable+'/disable',{});await syncBoard();return agentForm(d.disable)}
if(d.notice){const m=db.messages.find(m=>m.id===d.notice);await request('actions/ack',{id:m.id});await syncBoard();return detail(m.caseId,m.kind==='handoff'?'Handoffs':'Discussion')}
switch(d.act){
case 'menu':menu=!menu;render();break;
case 'filter':filterOpen=!filterOpen;render();break;
case 'clear':typeFilter='';agentFilter='';render();break;
case 'edit':editor(cs(cur));break;
case 'close':panel.close();break;
case 'newagent':agentForm('');break;
case 'invite':{const {code}=await request('invite',{});dialog('Invite supervisor','<p>Share this one-time invitation with the intended supervisor. It expires in one hour.</p><input class="field" readonly value="'+esc(code)+'">');break}
case 'account':dialog('Supervisor account',`<div class="identity"><span class="initial">${esc(human(humanId).initial)}</span><div><strong>${esc(who(humanId))}</strong><small>Human supervisor</small></div></div><p>${db.demo?'This workspace is a shared local demo.':'Your account belongs to this private workspace.'}</p><button class="btn" data-act="signout">${ic('exit')}Sign out</button>`);break;
case 'signout':await request('logout',{});panel.close();signed=false;testSteps=[];lastCase=null;authMode='login';go('Case board');break;
case 'delete':dialog('Delete case?',`<p>Delete <strong>${esc(cs(cur).title)}</strong> and its messages and handoff history from this workspace?</p><div class="actions"><button class="btn" data-act="edit">Keep case</button><button class="btn danger" data-act="confirmdelete">Delete case</button></div>`);break;
case 'confirmdelete':await request('actions/delete',{caseId:cur});panel.close();await syncBoard();toast('Case deleted');break;
}}catch(error){toast(error.message)}});
document.addEventListener('input',e=>{if(e.target.id==='search'){search=e.target.value;document.querySelector('#results').innerHTML=results()}});
document.addEventListener('change',e=>{if(e.target.name==='objectiveId')setObjectiveRuns();
if(e.target.name==='run'&&e.target.form?.id==='objectiveform')setObjectiveScope(e.target.form);
if(e.target.name==='stage')updateHandoffFields();switch(e.target.id){case 'agentFilter':agentFilter=e.target.value;render();break;case 'typeFilter':typeFilter=e.target.value;render();break;case 'inboxAgent':inboxAgent=e.target.value;render();break}});
document.addEventListener('submit',async e=>{
  e.preventDefault();const f=e.target,submit=f.querySelector('button:not([type="button"])');
  if(submit?.disabled)return;
  if(submit)submit.disabled=true;
  try{
    const form=new FormData(f),v=Object.fromEntries([...form].map(([k,x])=>[k,typeof x==='string'?x.trim():x]));
    if(f.hasAttribute('data-vote-form')){await submitVote(f.closest('[data-result-id]'),'dispute',v.reason);return}
    if(f.id==='login'){
      await request(authMode==='signup'?'signup':'login',v);authError='';await syncBoard(false);go('Case board');return;
    }
    let action,body;
    if(f.id==='objectiveform'){
      action='objective';
      body={caseId:cur,key:f.dataset.key,decision:'confirm',objectiveId:v.objectiveId,label:v.label,scope:v.scope,
        assessment:v.assessment,runId:v.run==='new'?'':v.run,newRun:v.run==='new'};
    }
    if(f.id==='agentform'){action='agent';body={...v,id:f.dataset.id}}
    if(f.id==='caseform'){action=cur?'update':'create';body={...v,caseId:cur,stage:Number(v.stage)}}
    if(f.id==='postmessage'){action='message';body={caseId:cur,to:v.to,text:v.text}}
    if(f.id==='handoff'){action='handoff';body={...v,caseId:cur,artifacts:form.getAll('pins')}}
    if(f.id==='pickup'){action='claim';body={caseId:cur,handoff:db.handoffs.filter(h=>h.caseId===cur).at(-1).id}}
    if(f.id==='upload')await uploadFile(cur,v.file);else await request('actions/'+action,body);
    await syncBoard();
    if(['agentform','caseform'].includes(f.id)){panel.close();toast('Saved')}else detail(cur,tab);
  }catch(error){if(f.id==='login'){authError=error.message;render()}else toast(error.message)}
  finally{if(submit)submit.disabled=false}
});
window.addEventListener('focus',()=>{if(signed&&!panel.open&&!testBusy)syncBoard().catch(e=>toast(e.message))});
setInterval(async()=>{if(!signed||document.hidden||panel.open||testBusy||['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName))return;
  try{const before=JSON.stringify(db);await syncBoard(false);if(before!==JSON.stringify(db))render()}catch(e){if(e.status===401){signed=false;render()}}
},4000);
boot();
