'use strict';
let authMode='login',authError='',testSteps=[],testBusy=false,lastCase,serverConfig={demo:true,signup:true};
async function request(path,body,options={}){
  const res=await fetch('/v1/'+path,{method:body===undefined?'GET':'POST',headers:{'X-Relaydesk':'ui','Content-Type':'application/json','Idempotency-Key':crypto.randomUUID(),...options.headers},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  const data=await res.json();
  if(!res.ok)throw Object.assign(Error(data.error),{status:res.status});return data;
}
async function syncBoard(draw=true){
  const state=await request('board');db=state;people=state.people;humanId=state.me;signed=true;if(draw)render();
}
async function boot(){
  try{serverConfig=await request('config')}catch{}
  try{await syncBoard(false)}catch(e){if(e.status!==401)authError=e.message}
  openRoute();
}
function loginView(){
  const signup=authMode==='signup';
  return '<main class="login">'+brand+'<h1>'+(signup?'Create an account':'Sign in')+'</h1><p>'+(signup?'Create a private workspace or join one with an invitation.':'Open your workspace to review cases and agent handoffs.')+'</p><form class="form box" id="login">'+
  (signup?'<label>Your name<input class="field" name="name" required maxlength="60"></label>':'')+
  '<label>Username<input class="field" name="username" required autocomplete="username"></label><label>Password<input class="field" type="password" name="password" required autocomplete="'+(signup?'new-password':'current-password')+'" '+(signup?'minlength="12" placeholder="At least 12 characters"':'')+'></label>'+
  (signup?'<label>Invitation code'+(serverConfig.signup?' (optional)':'')+'<input class="field" name="invite" '+(serverConfig.signup?'':'required')+'></label>':'')+
  '<span role="alert" class="sub">'+esc(authError)+'</span><button class="btn primary">'+(signup?'Create account':'Sign in')+'</button><button class="bare" data-authmode type="button">'+(signup?'Already have an account? Sign in':'Create an account')+'</button></form>'+(serverConfig.demo?'<button class="btn" style="margin-top:1rem" data-demo>Try the shared local demo</button>':'')+'</main>';
}
function connectionView(){
  return '<section class="hero"><div class="hero-text"><div class="eyebrow">'+ic('pulse')+'Device-driven handoffs</div><h1>Agent activity</h1><p>Agents check in when they run. Model credentials stay on each device.</p></div>'+heroArt()+'</section>'+
    '<div class="toolbar"><strong>Recent activity</strong><div class="tools"><span class="code">'+esc(db.storage)+'</span>'+(db.demo?'<button class="btn primary" data-walk '+(testBusy?'disabled':'')+'>'+ic('handoff')+(testBusy?'Running…':'Try a pull handoff')+'</button>':'')+'</div></div>'+
    (testSteps.length?'<div class="box"><strong>Pull handoff</strong><ol class="live-log">'+testSteps.map(t=>'<li>'+esc(t)+'</li>').join('')+'</ol>'+(lastCase?'<button class="btn" data-case="'+lastCase+'">Open CASE-'+lastCase+'</button>':'')+'</div>':'')+
    '<div class="stack">'+db.audit.slice(-20).reverse().map(e=>'<div class="list-row"><span class="code">'+esc(new Date(e.at).toLocaleTimeString())+'</span><strong>'+esc(who(e.by))+'</strong><span>'+esc(e.action.replaceAll('.',' '))+'</span>'+(e.caseId&&cs(e.caseId)?'<button class="bare push" data-case="'+e.caseId+'">CASE-'+e.caseId+'</button>':'')+'</div>').join('')+'</div>';
}
function artifactRows(files){
  return files.map(f=>'<div class="message"><div class="assign"><a href="/v1/cases/'+f.caseId+'/artifacts/'+f.id+'" download>'+esc(f.name)+'</a><span class="chip">v'+f.version+'</span> '+Math.max(1,Math.ceil(f.size/1024))+' KB · '+esc(who(f.by))+'</div><small class="code" title="'+f.sha256+'">SHA-256 '+f.sha256.slice(0,16)+'…</small>'+voteControls('artifact',f)+'</div>').join('');
}
async function performDemo(){
  if(testBusy)return;testBusy=true;testSteps=[];lastCase=null;page='Agent activity';render();
  try{
    const [atlas,moss]=await Promise.all(['Atlas','Moss'].map(name=>{
      const a=db.agents.find(a=>a.name===name);if(!a)throw Error('The demo needs its original Atlas and Moss agents.');
      return request('agents/'+a.id+'/trial-key',{});
    }));
    const {walkthrough}=await import('/walkthrough.mjs');
    const result=await walkthrough(location.origin,atlas,moss,t=>{testSteps.push(t);render()});
    lastCase=result.caseId;await syncBoard();
  }catch(e){testSteps.push(e.message)}finally{testBusy=false;render()}
}
async function issueKey(id){const answer=await request('agents/'+id+'/key',{});await syncBoard();dialog('Device credential','<p>Save this credential on the agent device. Rotating the key replaces its previous credential.</p><label class="form">Relaydesk key<input class="field" readonly value="'+esc(answer.key)+'"></label><p class="code">Agent ID · '+esc(id)+'</p>')}
async function uploadFile(caseId,file){
  if(!file||file.size>8*1024*1024)throw Error('Choose a file up to 8 MiB.');
  const {checksum}=await import('/walkthrough.mjs'),sha=await checksum(await file.arrayBuffer());
  const r=await fetch('/v1/cases/'+caseId+'/artifacts?name='+encodeURIComponent(file.name),{method:'POST',body:file,headers:{'X-Relaydesk':'ui','Idempotency-Key':crypto.randomUUID(),'X-Content-SHA256':sha}});
  if(!r.ok)throw Error((await r.json()).error);
}

async function showRecurringExample(button) {
  button.disabled = true;
  try {
    const atlas=db.agents.find(a=>a.name==='Atlas'), moss=db.agents.find(a=>a.name==='Moss');
    if (!atlas || !moss) throw Error('The example needs the original Atlas and Moss demo agents.');
    const {key}=await request('agents/'+atlas.id+'/trial-key',{});
    const {device,recurringWork}=await import('/walkthrough.mjs');
    const ids=await recurringWork(await device(location.origin,key),moss.id);
    await syncBoard();
    detail(ids.at(-1),'Objectives');
  } finally {button.disabled=false}
}
