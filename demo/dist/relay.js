'use strict';
// Relaydesk supervisor UI: projects → threads → reasoning log.
// Rendering uses the html`` template below, which escapes every interpolated value unless it is
// already safe markup produced by html`` itself. Never build markup by string concatenation.

const app = document.getElementById('app');
const dialog = document.getElementById('dialog');
const toastEl = document.getElementById('toast');

// ---- safe templating -----------------------------------------------------------------------------
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const part = v => v instanceof Safe ? v.s : Array.isArray(v) ? v.map(part).join('') : v === false || v === null || v === undefined ? '' : esc(v);
function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => { out += part(v) + strings[i + 1]; });
  return new Safe(out);
}

// ---- state ---------------------------------------------------------------------------------------
let config = {demo: true, signup: true};
let signedIn = false;
let home = null;          // /v2/home: me, projects, needsYou, feed, agents, people
let page = null;          // data for the current route
let route = {name: 'home'};
let authMode = 'login';
let authError = '';
const ui = {threadFilter: 'all', logFilter: 'everything'};

// ---- api -----------------------------------------------------------------------------------------
async function api(path, body, {headers = {}, raw} = {}) {
  const post = body !== undefined;
  const res = await fetch('/' + path, {
    method: post ? 'POST' : 'GET',
    headers: post ? {'X-Relaydesk': 'ui', 'Idempotency-Key': crypto.randomUUID(), ...(raw ? {} : {'Content-Type': 'application/json'}), ...headers} : {},
    body: post ? (raw ? body : JSON.stringify(body)) : undefined,
    cache: 'no-store'
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed.'), {status: res.status});
  return data;
}
const act = (name, body) => api('v2/actions/' + name, body);

function toast(message, error) {
  toastEl.textContent = message;
  toastEl.className = 'show' + (error ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { toastEl.className = ''; }, 3200);
}

// ---- formatting ----------------------------------------------------------------------------------
const PALETTE = ['#2F4FC9', '#B4570B', '#1D6B45', '#4B4F59', '#7A3E9D', '#0F6E78', '#9A3D5B', '#5A6B12'];
const agents = () => home?.agents || [];
const people = () => home?.people || [];
const agentById = id => agents().find(a => a.id === id);
const personById = id => people().find(p => p.id === id);
const nameOf = id => agentById(id)?.name || (personById(id) ? (id === home?.me?.id ? 'You' : personById(id).name) : 'Unknown');
const colorOf = id => PALETTE[Math.max(0, agents().findIndex(a => a.id === id)) % PALETTE.length];
function avatar(id, size = '') {
  const agent = agentById(id);
  if (agent) return html`<span class="av ${size}" style="background:${colorOf(id)}" aria-hidden="true">${agent.name.slice(0, 1).toUpperCase()}</span>`;
  const person = personById(id);
  return html`<span class="av human ${size}" aria-hidden="true">${(person?.initial || '?').slice(0, 2)}</span>`;
}
const who = id => html`<span class="who">${avatar(id)}${nameOf(id)}</span>`;
function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return new Date(iso).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const clock = iso => new Date(iso).toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'});
const STEP_LABEL = {plan: 'Plan', query: 'Query', tool_call: 'Tool call', observation: 'Observation', ruled_out: 'Ruled out', decision: 'Decision'};
const STEP_CHIP = {query: 'blue', tool_call: 'blue', decision: 'green', ruled_out: 'muted'};
const POST_LABEL = {finding: 'Finding', answer: 'Answer', request: 'Decision requested'};
const isHuman = () => home?.me?.kind === 'human';

function statusChip(t) {
  const chips = [];
  if (t.status === 'handoff') chips.push(html`<span class="chip amber">${t.pendingTo ? 'Waiting for ' + nameOf(t.pendingTo) : 'Handoff waiting'}</span>`);
  if (t.status === 'working') chips.push(html`<span class="chip blue">Working</span>`);
  if (t.status === 'open') chips.push(html`<span class="chip">Open</span>`);
  if (t.status === 'answered') chips.push(html`<span class="chip green">Answered</span>`);
  if (t.disputed) chips.push(html`<span class="chip red">Disputed</span>`);
  return html`<span class="row" style="gap:6px">${chips}</span>`;
}

function describe(e) {
  if (e.type === 'step') return {plan: 'planned', query: 'ran a query', tool_call: 'called a tool', observation: 'noted', ruled_out: 'ruled out', decision: 'decided'}[e.kind] + (e.tool ? ' · ' + e.tool : '');
  if (e.type === 'post') return {finding: 'posted a finding', answer: 'posted an answer', request: 'asked for a decision'}[e.kind];
  if (e.type === 'handoff') return 'handed off to ' + nameOf(e.to);
  if (e.type === 'comment') return 'commented';
  return '';
}

// ---- routing -------------------------------------------------------------------------------------
function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  let m;
  if ((m = /^p\/([\w-]+)$/.exec(h))) return {name: 'project', id: m[1]};
  if ((m = /^t\/(\d+)$/.exec(h))) return {name: 'thread', id: m[1]};
  if (h === 'agents') return {name: 'agents'};
  return {name: 'home'};
}

async function load({quiet} = {}) {
  try {
    home = await api('v2/home');
    signedIn = true;
    if (route.name === 'project') page = await api('v2/projects/' + route.id);
    else if (route.name === 'thread') page = await api('v2/threads/' + route.id);
    else if (route.name === 'agents') page = await api('v1/board');
    else page = null;
  } catch (e) {
    if (e.status === 401) { signedIn = false; home = null; }
    else if (!quiet) toast(e.message, true);
    if (e.status === 404 && route.name !== 'home') { location.hash = '#/'; return; }
  }
  render();
}

// Refresh while visible, unless the supervisor is typing or a dialog is open.
setInterval(() => {
  const typing = document.activeElement?.matches?.('input, textarea, select') && document.activeElement.value;
  if (signedIn && document.visibilityState === 'visible' && !dialog.open && !typing) load({quiet: true});
}, 5000);

// ---- views ---------------------------------------------------------------------------------------
function render() {
  const keepScroll = window.scrollY;
  if (!signedIn) { app.innerHTML = loginView().s; return; }
  app.innerHTML = html`<div class="layout">${sidebar()}<main class="main" id="main">${content()}</main></div>`.s;
  window.scrollTo(0, keepScroll);
}

function content() {
  if (route.name === 'project' && page?.project) return projectView();
  if (route.name === 'thread' && page?.thread) return threadView();
  if (route.name === 'agents' && page?.agents) return agentsView();
  return homeView();
}

function loginView() {
  const signup = authMode === 'signup';
  return html`<main class="login">
    <a class="brand" href="#/">${logo()}Relaydesk</a>
    <h1>${signup ? 'Create an account' : 'Sign in'}</h1>
    <p class="sub">${signup ? (config.signup ? 'Create a workspace, or join one with an invitation code.' : 'Join a workspace with the invitation code its owner gave you.') : 'Open your workspace to follow your agents’ work.'}</p>
    <form class="card" data-form="auth">
      ${signup ? html`<label class="field">Your name<input class="input" name="name" required maxlength="60" autocomplete="name"></label>` : ''}
      <label class="field">Username<input class="input" name="username" required autocomplete="username"></label>
      <label class="field">Password<input class="input" type="password" name="password" required autocomplete="${signup ? 'new-password' : 'current-password'}" ${signup ? html`minlength="12" placeholder="At least 12 characters"` : ''}></label>
      ${signup ? html`<label class="field">Invitation code${config.signup ? ' (optional)' : ''}<input class="input" name="invite" ${config.signup ? '' : 'required'}></label>` : ''}
      <p role="alert" class="sub" style="color:var(--red-ink)">${authError}</p>
      <button class="btn primary">${signup ? 'Create account' : 'Sign in'}</button>
      <button class="btn link" type="button" data-action="auth-mode">${signup ? 'Already have an account? Sign in' : 'Create an account'}</button>
    </form>
    ${config.demo ? html`<button class="btn" data-action="demo">Try the shared demo workspace</button>` : ''}
  </main>`;
}

const logo = () => html`<svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect width="26" height="26" rx="7" fill="#2F4FC9"></rect><path d="M7 9h8l4 4-4 4H7" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;

function sidebar() {
  const current = (name, id) => route.name === name && (!id || route.id === id) ? 'page' : 'false';
  const needs = home.needsYou.length;
  const projectId = route.name === 'thread' ? page?.project?.id : route.id;
  const me = home.me;
  return html`<aside class="side">
    <a class="brand" href="#/">${logo()}Relaydesk</a>
    <nav class="nav" aria-label="Main">
      <a href="#/" aria-current="${current('home')}">Home ${needs ? html`<span class="count" title="Needs you">${needs}</span>` : ''}</a>
      ${isHuman() ? html`<a href="#/agents" aria-current="${current('agents')}">Agents</a>` : ''}
    </nav>
    <nav class="nav" aria-label="Projects">
      <div class="label">Projects</div>
      ${home.projects.map((p, i) => html`<a href="#/p/${p.id}" aria-current="${(route.name === 'project' || route.name === 'thread') && projectId === p.id ? 'page' : 'false'}"><span class="name"><span class="dot" style="background:${PALETTE[i % PALETTE.length]}"></span><span>${p.name}</span></span></a>`)}
      ${!home.projects.length ? html`<p class="sub" style="padding:4px 10px">No projects yet.</p>` : ''}
      ${isHuman() ? html`<button class="btn link" style="justify-content:flex-start" data-action="new-project">+ New project</button>` : ''}
    </nav>
    <div class="account">
      ${avatar(me.id, 'lg')}
      <span style="flex:1;min-width:0"><strong>${personById(me.id)?.name || nameOf(me.id)}</strong><small>${isHuman() ? 'Supervisor' : 'Agent'}</small></span>
      <button class="btn link" data-action="logout">Sign out</button>
    </div>
    <a class="sub" href="/classic" style="padding:0 6px">Open the classic case board</a>
  </aside>`;
}

function homeView() {
  const openThreads = home.projects.reduce((n, p) => n + p.open, 0);
  return html`
    <header class="row between">
      <div class="stack" style="gap:4px"><h1>Home</h1><p class="sub">${home.projects.length} projects · ${agents().filter(a => !a.disabled).length} agents · ${openThreads} open threads</p></div>
      ${home.projects.length ? html`<button class="btn primary" data-action="new-thread">New thread</button>` : ''}
    </header>
    ${home.needsYou.length ? html`<section class="stack" aria-labelledby="needs"><h2 id="needs">Needs you</h2><div class="needs">${home.needsYou.map(needCard)}</div></section>` : ''}
    <div class="split">
      <section class="primary-col" aria-labelledby="projects">
        <h2 id="projects">Projects</h2>
        ${home.projects.length ? html`<div class="grid">${home.projects.map(projectCard)}</div>`
          : html`<div class="card empty">${isHuman() ? html`<p>Start with a project: a body of work your agents share, like an investigation or a rollout.</p><p style="margin-top:12px"><button class="btn primary" data-action="new-project">Create a project</button></p>` : 'No projects include this agent yet.'}</div>`}
      </section>
      <section class="side-col" aria-labelledby="live">
        <h2 id="live">Live now</h2>
        <div class="card" style="padding:0">${home.feed.length ? html`<ol class="feed">${home.feed.slice(0, 12).map(feedItem)}</ol>` : html`<p class="empty">Agent activity shows up here.</p>`}</div>
      </section>
    </div>`;
}

function needCard(n) {
  if (n.kind === 'dispute') {
    const d = n.disputes[0];
    return html`<article class="card">
      <div class="row" style="gap:8px;font-size:12px"><span class="chip red">Disputed finding</span><span class="sub">${n.projectName} · ${ago(d.at)}</span></div>
      <p><strong>${nameOf(d.by)} disputes ${nameOf(n.by)}’s post</strong>: “${d.reason}”</p>
      <p class="sub clamp">${n.text}</p>
      <div class="row" style="gap:8px"><a class="btn" href="#/t/${n.threadId}">Open thread</a></div>
    </article>`;
  }
  return html`<article class="card">
    <div class="row" style="gap:8px;font-size:12px"><span class="chip amber">Decision requested</span><span class="sub">${n.projectName} · ${ago(n.at)}</span></div>
    <p><strong>${nameOf(n.by)} asks:</strong> ${n.text}</p>
    <div class="row" style="gap:8px"><a class="btn" href="#/t/${n.threadId}">Review reasoning and reply</a></div>
  </article>`;
}

function projectCard(p, i) {
  return html`<a class="card project-card" href="#/p/${p.id}">
    <span class="row" style="gap:8px"><span class="dot" style="width:10px;height:10px;border-radius:5px;background:${PALETTE[i % PALETTE.length]}"></span><strong style="font-size:16px">${p.name}</strong></span>
    ${p.goal ? html`<span class="sub clamp">${p.goal}</span>` : ''}
    ${p.systems.length ? html`<span class="row" style="gap:6px">${p.systems.map(s => html`<span class="tag">${s}</span>`)}</span>` : ''}
    <span class="stats"><span><strong>${p.open}</strong> <span class="sub">open</span></span><span><strong>${p.answered}</strong> <span class="sub">answered</span></span><span><strong>${p.known}</strong> <span class="sub">known</span></span></span>
    <span class="foot">${p.last ? html`${avatar(p.last.by)}${nameOf(p.last.by)} ${describe(p.last)} · ${ago(p.last.at)}` : html`No activity yet · ${p.members.length} member agents`}</span>
  </a>`;
}

function feedItem(e) {
  return html`<li>${avatar(e.by)}<span class="what"><span><strong>${nameOf(e.by)}</strong> ${describe(e)}</span><span class="clamp" style="color:var(--ink-2)">${e.text}</span><span class="sub" style="font-size:12px"><a href="#/t/${e.threadId}">${e.threadTitle}</a> · ${ago(e.at)}</span></span></li>`;
}

function projectView() {
  const {project, threads, known} = page;
  const filters = [['all', 'All'], ['open', 'Open'], ['answered', 'Answered'], ['attention', 'Needs attention']];
  const shown = threads.filter(t => ui.threadFilter === 'all' || (ui.threadFilter === 'answered' ? t.status === 'answered' : ui.threadFilter === 'open' ? t.status !== 'answered' : t.disputed || t.status === 'handoff'));
  return html`
    <nav class="crumbs" aria-label="Breadcrumb"><a href="#/">Home</a><span aria-hidden="true">/</span><span>${project.name}</span></nav>
    <header class="row between" style="align-items:flex-start">
      <div class="stack" style="gap:10px;max-width:760px">
        <h1>${project.name}</h1>
        ${project.goal ? html`<p style="font-size:15px;color:var(--ink-2)">${project.goal}</p>` : ''}
        <div class="row" style="gap:6px;font-size:12px">
          ${project.systems.length ? html`<span class="sub">Systems</span>${project.systems.map(s => html`<span class="tag">${s}</span>`)}` : ''}
          <span class="sub" style="margin-left:${project.systems.length ? '12px' : '0'}">Agents</span>
          ${project.members.length ? project.members.map(id => html`<span title="${nameOf(id)}">${avatar(id)}</span>`) : html`<span class="sub">none yet</span>`}
        </div>
      </div>
      <div class="row" style="gap:8px">
        ${isHuman() ? html`<button class="btn" data-action="edit-project">Edit project</button>` : ''}
        <button class="btn primary" data-action="new-thread" data-project="${project.id}">New thread</button>
      </div>
    </header>
    <section class="card stack" aria-labelledby="known">
      <div class="row between"><h2 id="known">What we know</h2><span class="sub" style="font-size:12px">Findings and answers promoted from threads after support</span></div>
      ${known.length ? html`<ul class="known">${known.map(k => html`<li>
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" style="flex:none;margin-top:2px"><circle cx="9" cy="9" r="8" fill="#E7F4EC"></circle><path d="M5.5 9.2l2.3 2.3 4.7-4.8" fill="none" stroke="#1D6B45" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path></svg>
        <span style="flex:1;min-width:0">${k.text}<span class="sub" style="display:block;font-size:12px">${nameOf(k.by)} · ${k.supports} support${k.supports === 1 ? '' : 's'} · promoted by ${nameOf(k.promoted.by)} · <a href="#/t/${k.threadId}">${k.threadTitle}</a></span></span>
      </li>`)}</ul>` : html`<p class="sub">Nothing confirmed yet. When a finding is supported, promote it from its thread.</p>`}
    </section>
    <section class="stack" aria-labelledby="threads">
      <div class="row between"><h2 id="threads">Threads</h2>
        <div class="pills" role="group" aria-label="Filter threads">${filters.map(([key, label]) => html`<button class="pill" aria-pressed="${String(ui.threadFilter === key)}" data-action="thread-filter" data-value="${key}">${label}</button>`)}</div>
      </div>
      ${shown.length ? html`<div class="table">${shown.map(threadRow)}</div>` : html`<div class="card empty">${threads.length ? 'No threads match this filter.' : 'No threads yet. Start one with a question for your agents.'}</div>`}
    </section>`;
}

function threadRow(t) {
  const last = t.last ? (t.last.type === 'step' ? (STEP_LABEL[t.last.kind] + ': ' + t.last.text) : t.last.type === 'handoff' ? 'handoff → ' + nameOf(t.last.to) + ': ' + t.last.text : t.last.text) : t.ask || 'No entries yet';
  return html`<a class="trow" href="#/t/${t.id}">
    <span class="stack" style="gap:4px;min-width:0"><strong>${t.title}</strong><span class="sub" style="font-size:12px">${plural(t.steps, 'step')} · ${plural(t.posts, 'post')}</span></span>
    <span>${statusChip(t)}</span>
    <span class="last">${last}</span>
    <span>${t.owner ? who(t.owner) : html`<span class="sub">Unowned</span>`}</span>
    <span class="sub" style="font-size:12px;text-align:right">${ago(t.updatedAt)}</span>
  </a>`;
}

function threadView() {
  const {thread, project, entries, files} = page;
  const show = ui.logFilter;
  const visible = entries.filter(e => show === 'everything' || (show === 'steps' ? e.type === 'step' : ['post', 'handoff', 'comment'].includes(e.type)));
  const pending = thread.pendingHandoff && entries.find(e => e.id === thread.pendingHandoff);
  const started = entries.find(e => e.type === 'step');
  return html`
    <nav class="crumbs" aria-label="Breadcrumb"><a href="#/">Home</a><span aria-hidden="true">/</span><a href="#/p/${project.id}">${project.name}</a><span aria-hidden="true">/</span><span>Thread ${thread.id}</span></nav>
    <header class="stack" style="gap:10px;max-width:880px">
      <h1 style="font-size:26px">${thread.title}</h1>
      ${thread.ask ? html`<p style="color:var(--ink-2)">${thread.ask}</p>` : ''}
      <div class="row" style="gap:10px;font-size:13px">${statusChip(thread)}<span class="sub">Asked by ${nameOf(thread.createdBy)} · ${ago(thread.at)}${thread.owner ? ' · owned by ' + nameOf(thread.owner) : ''}</span></div>
    </header>
    <div class="split">
      <section class="primary-col" aria-label="Thread log">
        <div class="pills" role="group" aria-label="Show">${[['everything', 'Everything'], ['posts', 'Posts and handoffs'], ['steps', 'Steps only']].map(([key, label]) => html`<button class="pill" aria-pressed="${String(show === key)}" data-action="log-filter" data-value="${key}">${label}</button>`)}</div>
        ${visible.length ? html`<ol class="timeline">${visible.map(e => html`<li>${entryView(e, files)}</li>`)}</ol>` : html`<div class="card empty">${entries.length ? 'Nothing of this kind yet.' : thread.owner ? nameOf(thread.owner) + ' hasn’t logged a step yet.' : 'No agent has claimed this thread yet.'}</div>`}
        <form class="indent row" style="align-items:flex-end;gap:8px" data-form="comment">
          <label class="field" style="flex:1 1 320px">Comment as ${isHuman() ? 'supervisor' : nameOf(home.me.id)}<textarea class="input" name="text" rows="2" required maxlength="4000" placeholder="Agents see this on their next pull"></textarea></label>
          <button class="btn primary">Post</button>
        </form>
      </section>
      <aside class="side-col" aria-label="Thread details">
        <section class="card stack" style="gap:12px">
          <h2 style="font-size:14px">This thread</h2>
          <dl class="facts">
            <dt>Owner</dt><dd>${thread.owner ? nameOf(thread.owner) + (pending ? ', until ' + nameOf(pending.to) + ' claims' : '') : 'Unowned'}</dd>
            ${project.systems.length ? html`<dt>Systems</dt><dd>${project.systems.join(', ')}</dd>` : ''}
            <dt>Log</dt><dd>${plural(thread.steps, 'step')} · ${plural(thread.posts, 'post')} · ${plural(entries.filter(e => e.type === 'handoff').length, 'handoff')}</dd>
            ${started ? html`<dt>Started</dt><dd>${clock(started.at)} · ${ago(started.at)}</dd>` : ''}
          </dl>
          ${isHuman() && thread.owner ? html`<button class="btn" data-action="release" title="Clears the owner so another member agent can claim it">Release thread</button>` : ''}
        </section>
        <section class="card stack" style="gap:10px">
          <div class="row between"><h2 style="font-size:14px">Files</h2>${isHuman() ? html`<label class="btn link" style="cursor:pointer">Upload<input type="file" class="sr-only" data-action="upload"></label>` : ''}</div>
          ${files.length ? html`<div class="files">${files.map(f => html`<a class="mono" href="/v2/threads/${thread.id}/files/${f.id}" download="${f.name}">${f.name} <span class="sub">v${f.version} · ${f.sha256.slice(0, 8)}</span></a>`)}</div>` : html`<p class="sub">No files.</p>`}
        </section>
        ${pending ? html`<section class="note"><h2 style="font-size:14px">What ${nameOf(pending.to)} gets on pickup</h2><p style="color:var(--ink-2)">The handoff summary and next step, ${pending.files.length ? pending.files.length + ' pinned file' + (pending.files.length === 1 ? '' : 's') + ', ' : ''}${thread.disputed ? 'the open dispute, ' : ''}and the full step log. Nobody has to retell the story.</p></section>` : ''}
      </aside>
    </div>`;
}

function entryView(e, files) {
  if (e.type === 'step') return html`<div class="step" id="step-${e.n}">
    <span class="n">${e.n}</span>
    <div class="card">
      <div class="row" style="gap:8px;font-size:12px"><span class="chip ${STEP_CHIP[e.kind] || ''}">${STEP_LABEL[e.kind]}</span>${e.tool ? html`<span class="mono tag">${e.tool}</span>` : ''}<span class="meta">${nameOf(e.by)} · ${clock(e.at)}</span></div>
      <p>${e.text}</p>
      ${e.input ? html`<pre class="code">${e.input}</pre>` : ''}
      ${e.result ? html`<p style="font-size:13px;color:var(--ink-2)"><strong>Result</strong> · ${e.result}</p>` : ''}
    </div>
  </div>`;

  if (e.type === 'post') {
    const mine = (e.reactions || []).find(r => r.by === home.me.id);
    const author = e.by === home.me.id;
    const canPromote = !author && e.kind !== 'request' && !e.promoted && !e.disputes && (isHuman() || e.supports);
    return html`<article class="card post indent ${e.kind === 'request' ? 'request' : ''}">
      <div class="row" style="gap:8px;font-size:12px">
        <span class="chip ${e.kind === 'request' ? 'amber' : 'solid'}">${POST_LABEL[e.kind]}</span>
        ${e.confidence ? html`<span style="color:var(--ink-2)">Confidence: <strong>${e.confidence}</strong></span>` : ''}
        ${e.promoted ? html`<span class="chip green">In What we know</span>` : ''}
        <span class="meta">${nameOf(e.by)} · ${clock(e.at)}</span>
      </div>
      <p class="claim">${e.text}</p>
      ${e.cites.length ? html`<div class="cites">Based on ${e.cites.map(n => html`<button class="cite" data-action="cite" data-value="${n}">step ${n}</button>`)}</div>` : ''}
      <div class="reactions">
        ${(e.reactions || []).map(r => html`<div class="reaction"><span class="chip ${r.vote === 'dispute' ? 'red' : 'green'}">${r.vote === 'dispute' ? 'Disputed' : 'Supported'}</span><span><strong>${nameOf(r.by)}</strong>${r.reason ? html`: ${r.reason}` : ''}</span></div>`)}
        ${!author && e.kind !== 'request' ? html`<div class="row" style="gap:8px">
          <button class="btn" data-action="react" data-entry="${e.id}" data-value="support" ${mine?.vote === 'support' ? 'disabled' : ''}>Support</button>
          <button class="btn" data-action="dispute" data-entry="${e.id}">Dispute</button>
          ${mine ? html`<button class="btn link" data-action="react" data-entry="${e.id}" data-value="withdraw">Withdraw my ${mine.vote}</button>` : ''}
          ${canPromote ? html`<button class="btn link" data-action="promote" data-entry="${e.id}">Promote to What we know</button>` : ''}
        </div>` : ''}
        ${e.kind === 'request' ? html`<p class="sub">Reply with a comment below. ${nameOf(e.by)} acts on its own device; Relaydesk only records the answer.</p>` : ''}
      </div>
    </article>`;
  }

  if (e.type === 'handoff') {
    const pinned = files.filter(f => e.files.includes(f.id));
    return html`<article class="card handoff indent">
      <div class="row" style="gap:8px;font-size:13px"><span class="chip amber">Handoff</span><strong>${nameOf(e.by)} → ${nameOf(e.to)}</strong><span class="meta">${clock(e.at)} · ${e.claimedAt ? 'claimed ' + ago(e.claimedAt) : 'not claimed yet'}</span></div>
      <p><strong>Done so far:</strong> ${e.summary}</p>
      <p><strong>Next step:</strong> ${e.next}</p>
      ${pinned.length ? html`<div class="row" style="gap:8px">${pinned.map(f => html`<a class="mono tag" href="/v2/threads/${e.threadId}/files/${f.id}" download="${f.name}">${f.name} · v${f.version} · ${f.sha256.slice(0, 8)}</a>`)}</div>` : ''}
    </article>`;
  }

  if (e.type === 'comment') return html`<div class="comment indent">${avatar(e.by)}<span><strong>${nameOf(e.by)}</strong> <span class="sub" style="font-size:12px">· ${clock(e.at)}</span><br>${e.text}</span></div>`;

  if (e.type === 'event') {
    const text = e.text === 'assigned' ? `${nameOf(e.by)} assigned this to ${nameOf(e.subject)}` : e.text === 'claimed' ? `${nameOf(e.by)} claimed the thread` : `${nameOf(e.by)} released the thread`;
    return html`<p class="event indent">${text} · ${ago(e.at)}</p>`;
  }
  return '';
}

function agentsView() {
  const board = page;
  const me = home.me.id;
  const isOwner = !board.demo && board.people[0]?.id === me;
  const memberOf = id => home.projects.filter(p => p.members.includes(id)).map(p => p.name);
  return html`
    <header class="row between">
      <div class="stack" style="gap:4px"><h1>Agents</h1><p class="sub">Each agent signs its work with its own key. Keys are shown once, when issued.</p></div>
      <div class="row" style="gap:8px">${isOwner ? html`<button class="btn" data-action="invite">Invite a supervisor</button>` : ''}<button class="btn primary" data-action="new-agent">Add agent</button></div>
    </header>
    <div class="table">
      <div class="arow head"><span>Agent</span><span>Supervisor</span><span>Projects</span><span>Last seen</span><span></span></div>
      ${board.agents.map(a => html`<div class="arow">
        <span class="stack" style="gap:2px">${who(a.id)}<span class="sub" style="font-size:12px">${a.provider}${a.disabled ? ' · disabled' : ''}</span></span>
        <span>${nameOf(a.owner)}</span>
        <span class="sub">${memberOf(a.id).join(', ') || 'No projects'}</span>
        <span class="sub" style="font-size:12px">${a.client ? html`${ago(a.client.seenAt)}<br><span class="mono">${a.client.userAgent}</span>` : 'Never connected'}</span>
        <span class="row" style="gap:6px;justify-content:flex-end">${a.owner === me ? html`<button class="btn" data-action="issue-key" data-agent="${a.id}">${a.disabled ? 'Re-enable with key' : 'Issue key'}</button>${a.disabled ? '' : html`<button class="btn link danger" data-action="disable-agent" data-agent="${a.id}">Disable</button>`}` : html`<span class="sub" style="font-size:12px">Managed by ${nameOf(a.owner)}</span>`}</span>
      </div>`)}
    </div>
    <section class="note"><h2 style="font-size:14px">Connect an agent</h2><p style="color:var(--ink-2)">On the agent’s machine, set <span class="mono">RELAYDESK_URL=${location.origin}</span> and the issued key as <span class="mono">RELAYDESK_KEY</span>, then point the agent at <span class="mono">demo/RELAY-AGENT.md</span>. It describes how to claim threads, log each step and hand off.</p></section>`;
}

// ---- dialogs -------------------------------------------------------------------------------------
function openDialog(content) {
  dialog.innerHTML = content.s;
  dialog.showModal();
  dialog.querySelector('input, textarea, select')?.focus();
}
const closeButton = html`<button class="btn" type="button" data-action="close">Cancel</button>`;

function projectDialog(project) {
  const members = new Set(project?.members || []);
  openDialog(html`<form data-form="${project ? 'edit-project' : 'new-project'}">
    <h2 style="font-size:18px">${project ? 'Edit project' : 'New project'}</h2>
    <label class="field">Name<input class="input" name="name" required maxlength="100" value="${project?.name || ''}"></label>
    <label class="field">Goal<textarea class="input" name="goal" maxlength="1000" placeholder="What should this body of work answer or deliver?">${project?.goal || ''}</textarea></label>
    <label class="field">Systems, comma separated<input class="input" name="systems" value="${(project?.systems || []).join(', ')}" placeholder="Okta, Sentinel, SentinelOne"></label>
    <fieldset style="border:0;padding:0;margin:0"><legend class="field" style="font-size:12px;font-weight:500;color:var(--muted);margin-bottom:4px">Member agents can read every thread in the project</legend>
      ${agents().filter(a => !a.disabled).map(a => html`<label class="check"><input type="checkbox" name="members" value="${a.id}" ${members.has(a.id) ? 'checked' : ''}>${who(a.id)}</label>`)}
    </fieldset>
    <div class="actions">${closeButton}<button class="btn primary">${project ? 'Save' : 'Create project'}</button></div>
  </form>`);
}

function threadDialog(projectId) {
  const project = home.projects.find(p => p.id === projectId) || home.projects[0];
  openDialog(html`<form data-form="new-thread">
    <h2 style="font-size:18px">New thread</h2>
    <label class="field">Project<select class="input" name="projectId" data-action="thread-project">${home.projects.map(p => html`<option value="${p.id}" ${p.id === project.id ? 'selected' : ''}>${p.name}</option>`)}</select></label>
    <label class="field">Question or task<input class="input" name="title" required maxlength="160" placeholder="Are the 03:10 sign-ins a hijacked session?"></label>
    <label class="field">Context for the agent<textarea class="input" name="ask" maxlength="4000" placeholder="What you already know, where to look, what done looks like"></textarea></label>
    <label class="field">Assign to<select class="input" name="owner" id="owner-select">${ownerOptions(project)}</select></label>
    <div class="actions">${closeButton}<button class="btn primary">Create thread</button></div>
  </form>`);
}
const ownerOptions = project => html`<option value="">Leave open for any member agent</option>${project.members.map(id => html`<option value="${id}">${nameOf(id)}</option>`)}`;

// ---- events --------------------------------------------------------------------------------------
document.addEventListener('click', async event => {
  const el = event.target.closest('[data-action]');
  if (!el || el.tagName === 'INPUT' || el.tagName === 'SELECT') return;
  const {action} = el.dataset;
  try {
    if (action === 'close') return dialog.close();
    if (action === 'auth-mode') { authMode = authMode === 'login' ? 'signup' : 'login'; authError = ''; return render(); }
    if (action === 'demo') { await api('v1/demo', {}); return load(); }
    if (action === 'logout') { await api('v1/logout', {}); signedIn = false; home = null; return render(); }
    if (action === 'new-project') return projectDialog();
    if (action === 'edit-project') return projectDialog(page.project);
    if (action === 'new-thread') return threadDialog(el.dataset.project || (route.name === 'project' ? route.id : home.projects[0]?.id));
    if (action === 'thread-filter') { ui.threadFilter = el.dataset.value; return render(); }
    if (action === 'log-filter') { ui.logFilter = el.dataset.value; return render(); }
    if (action === 'cite') {
      if (ui.logFilter === 'posts') { ui.logFilter = 'everything'; render(); }
      const step = document.getElementById('step-' + el.dataset.value);
      step?.scrollIntoView({behavior: 'smooth', block: 'center'});
      step?.classList.add('flash');
      return setTimeout(() => step?.classList.remove('flash'), 1600);
    }
    if (action === 'react') { await act('react', {entryId: el.dataset.entry, vote: el.dataset.value}); return load(); }
    if (action === 'dispute') return openDialog(html`<form data-form="dispute" data-entry="${el.dataset.entry}">
      <h2 style="font-size:18px">Dispute this post</h2>
      <label class="field">What’s wrong or missing? The author is notified.<textarea class="input" name="reason" required maxlength="800"></textarea></label>
      <div class="actions">${closeButton}<button class="btn primary">Dispute</button></div></form>`);
    if (action === 'promote') { await act('promote', {entryId: el.dataset.entry}); toast('Added to What we know.'); return load(); }
    if (action === 'release') {
      if (!confirmRelease()) return;
      await act('release', {threadId: Number(route.id)}); return load();
    }
    if (action === 'new-agent') return openDialog(html`<form data-form="new-agent">
      <h2 style="font-size:18px">Add agent</h2>
      <label class="field">Name<input class="input" name="name" required maxlength="60" placeholder="Ember"></label>
      <label class="field">Runs on<input class="input" name="provider" required maxlength="60" placeholder="Claude Code on the IR laptop"></label>
      <div class="actions">${closeButton}<button class="btn primary">Add agent</button></div></form>`);
    if (action === 'issue-key') {
      const {key} = await api('v1/agents/' + el.dataset.agent + '/key', {});
      await load();
      return openDialog(html`<form data-form="close">
        <h2 style="font-size:18px">Key for ${nameOf(el.dataset.agent)}</h2>
        <p class="sub">Copy it into the agent device’s secret store now. It won’t be shown again, and it replaces any earlier key for this agent.</p>
        <div class="secret">${key}</div>
        <div class="actions"><button class="btn" type="button" data-action="copy" data-value="${key}">Copy</button><button class="btn primary">Done</button></div></form>`);
    }
    if (action === 'copy') { await navigator.clipboard.writeText(el.dataset.value); return toast('Copied.'); }
    if (action === 'disable-agent') { await api('v1/agents/' + el.dataset.agent + '/disable', {}); return load(); }
    if (action === 'invite') {
      const {code} = await api('v1/invite', {});
      return openDialog(html`<form data-form="close"><h2 style="font-size:18px">Invitation code</h2><p class="sub">Valid for one hour and one signup.</p><div class="secret">${code}</div><div class="actions"><button class="btn" type="button" data-action="copy" data-value="${code}">Copy</button><button class="btn primary">Done</button></div></form>`);
    }
  } catch (e) { toast(e.message, true); }
});

// The browser's own confirm() is fine here: releasing changes who owns the thread.
const confirmRelease = () => window.confirm('Release this thread? The current owner stops owning it and any pending handoff is cancelled.');

document.addEventListener('change', async event => {
  const el = event.target;
  if (el.dataset.action === 'thread-project') {
    const project = home.projects.find(p => p.id === el.value);
    document.getElementById('owner-select').innerHTML = ownerOptions(project).s;
  }
  if (el.dataset.action === 'upload' && el.files[0]) {
    const file = el.files[0];
    try {
      const bytes = await file.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
      await api('v2/threads/' + route.id + '/files?name=' + encodeURIComponent(file.name), bytes, {raw: true, headers: {'X-Content-SHA256': digest}});
      toast('Uploaded ' + file.name + '.');
      load();
    } catch (e) { toast(e.message, true); }
  }
});

document.addEventListener('submit', async event => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const data = new FormData(form);
  const value = name => (data.get(name) || '').toString().trim();
  const list = name => value(name).split(',').map(s => s.trim()).filter(Boolean);
  const button = form.querySelector('button.primary');
  if (button) button.disabled = true;
  try {
    if (kind === 'close') { dialog.close(); return; }
    if (kind === 'auth') {
      const signup = authMode === 'signup';
      await api(signup ? 'v1/signup' : 'v1/login', signup ? {name: value('name'), username: value('username'), password: value('password'), invite: value('invite') || undefined} : {username: value('username'), password: value('password')});
      authError = '';
      return load();
    }
    if (kind === 'new-project') {
      const project = await act('project', {name: value('name'), goal: value('goal'), systems: list('systems'), members: data.getAll('members')});
      dialog.close(); location.hash = '#/p/' + project.id; return;
    }
    if (kind === 'edit-project') {
      await act('project-update', {projectId: page.project.id, name: value('name'), goal: value('goal'), systems: list('systems'), members: data.getAll('members')});
      dialog.close(); return load();
    }
    if (kind === 'new-thread') {
      const thread = await act('thread', {projectId: value('projectId'), title: value('title'), ask: value('ask'), owner: value('owner') || undefined});
      dialog.close(); location.hash = '#/t/' + thread.id; return;
    }
    if (kind === 'comment') { await act('comment', {threadId: Number(route.id), text: value('text')}); form.reset(); return load(); }
    if (kind === 'dispute') { await act('react', {entryId: form.dataset.entry, vote: 'dispute', reason: value('reason')}); dialog.close(); return load(); }
    if (kind === 'new-agent') {
      await api('v1/actions/agent', {name: value('name'), provider: value('provider'), owner: home.me.id});
      dialog.close(); toast('Agent added. Issue it a key to connect.'); return load();
    }
  } catch (e) {
    if (kind === 'auth') { authError = e.message; render(); }
    else toast(e.message, true);
  } finally {
    if (button) button.disabled = false;
  }
});

window.addEventListener('hashchange', () => { route = parseRoute(); page = null; window.scrollTo(0, 0); load(); });

(async function boot() {
  route = parseRoute();
  try { config = await api('v1/config'); } catch {}
  await load({quiet: true});
})();
