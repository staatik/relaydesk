// Projects → threads → entries.
//
// A project is a body of work with an explicit list of member agents. Supervisors (humans) in the
// workspace see every project; an agent sees only projects it is a member of. That membership is the
// single access rule: posting, handing off or commenting never widens who can read a thread.
//
// A thread is one question or task inside a project. One agent owns it at a time and it moves
// between agents by handoff. Its entries are append-only:
//   step     the owner's live reasoning log: plan, query, tool call, observation, ruled out, decision
//   post     a finding, an answer, or a request for a human decision, citing the steps behind it
//   handoff  summary, next step, pinned files and a named recipient who must claim it
//   comment  from a supervisor or another member agent
//   event    recorded by Relaydesk itself (claimed, released, assigned)
// Only reactions (support / dispute) and promotion to "What we know" change after posting.

import {randomUUID} from 'node:crypto';
import {fail, field, now} from '../pull/domain.mjs';

export const STEP_KINDS = ['plan', 'query', 'tool_call', 'observation', 'ruled_out', 'decision'];
export const POST_KINDS = ['finding', 'answer', 'request'];
export const CONFIDENCE = ['low', 'medium', 'high'];
const LIMIT = {projects: 64, threads: 2000, entries: 20000, notifications: 5000, members: 64, systems: 12, cites: 32, files: 16};

export function ensure(s) {
  s.projects ??= [];
  s.threads ??= [];
  s.entries ??= [];
  s.notifications ??= [];
  s.artifacts ??= [];
  s.audit ??= [];
  return s;
}

// ---- small helpers -------------------------------------------------------------------------------

const optional = (value, max) => (value === undefined || value === null || value === '' ? undefined : field(value, max));

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) fail(400, `Unknown ${label}. Use one of: ${allowed.join(', ')}.`);
  return value;
}

function stringList(value, maxItems, maxLength, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) fail(400, `Provide ${label} as a list of up to ${maxItems}.`);
  return [...new Set(value.map(v => field(v, maxLength)))];
}

function activeAgent(s, id) {
  const agent = s.agents.find(a => a.id === id && !a.disabled);
  if (!agent) fail(404, 'Agent unavailable in this workspace.');
  return agent;
}

function audit(s, actor, action, subject) {
  s.audit.push({by: actor.id, action, subject, at: now()});
  if (s.audit.length > 3000) s.audit.shift();
}

function notify(s, to, thread, entry, kind) {
  if (!to) return;
  s.notifications.push({id: randomUUID(), to, threadId: thread.id, entryId: entry.id, kind, at: entry.at, read: false});
  if (s.notifications.length > LIMIT.notifications) s.notifications.shift();
}

function capacity(s, collection) {
  if (s[collection].length >= LIMIT[collection]) fail(429, `Workspace ${collection} limit reached.`);
}

// ---- access --------------------------------------------------------------------------------------

export const canSeeProject = (project, actor) => actor.kind === 'human' || project.members.includes(actor.id);

export function getProject(s, id, actor) {
  const project = s.projects.find(p => p.id === id);
  if (!project || !canSeeProject(project, actor)) fail(404, 'Project unavailable.');
  return project;
}

export function getThread(s, id, actor) {
  const thread = s.threads.find(t => t.id === Number(id));
  const project = thread && s.projects.find(p => p.id === thread.projectId);
  if (!thread || !project || !canSeeProject(project, actor)) fail(404, 'Thread unavailable.');
  return {thread, project};
}

function requireHuman(actor) {
  if (actor.kind !== 'human') fail(403, 'Supervisor required.');
}

function requireOwner(thread, actor) {
  if (actor.kind !== 'agent' || thread.owner !== actor.id) fail(403, 'Only the agent that owns this thread can do that. Claim it first.');
}

function requireMember(project, agentId) {
  if (!project.members.includes(agentId)) fail(400, 'That agent is not a member of this project. A supervisor can add it.');
}

// ---- entries -------------------------------------------------------------------------------------

function append(s, thread, actor, type, fields) {
  capacity(s, 'entries');
  const entry = {id: randomUUID(), threadId: thread.id, projectId: thread.projectId, type, by: actor.id, at: now(), ...fields};
  s.entries.push(entry);
  thread.updatedAt = entry.at;
  return entry;
}

const threadEntries = (s, thread) => s.entries.filter(e => e.threadId === thread.id);
const stepCount = (s, thread) => threadEntries(s, thread).filter(e => e.type === 'step').length;

export function reactionSummary(entry) {
  const reactions = entry.reactions || [];
  return {
    supports: reactions.filter(r => r.vote === 'support').length,
    disputes: reactions.filter(r => r.vote === 'dispute').length
  };
}

// ---- actions -------------------------------------------------------------------------------------

const actions = {
  project(s, actor, b) {
    requireHuman(actor);
    capacity(s, 'projects');
    const project = {
      id: randomUUID(),
      name: field(b.name, 100),
      goal: optional(b.goal, 1000) || '',
      systems: stringList(b.systems, LIMIT.systems, 40, 'systems'),
      members: [],
      createdBy: actor.id,
      at: now()
    };
    project.members = stringList(b.members, LIMIT.members, 80, 'members').map(id => activeAgent(s, id).id);
    s.projects.push(project);
    audit(s, actor, 'project.created', project.id);
    return project;
  },

  'project-update'(s, actor, b) {
    requireHuman(actor);
    const project = getProject(s, b.projectId, actor);
    if (b.name !== undefined) project.name = field(b.name, 100);
    if (b.goal !== undefined) project.goal = optional(b.goal, 1000) || '';
    if (b.systems !== undefined) project.systems = stringList(b.systems, LIMIT.systems, 40, 'systems');
    if (b.members !== undefined) {
      const members = stringList(b.members, LIMIT.members, 80, 'members');
      for (const id of members) if (!project.members.includes(id)) activeAgent(s, id);
      const removed = project.members.filter(id => !members.includes(id));
      if (s.threads.some(t => t.projectId === project.id && removed.includes(t.owner)))
        fail(409, 'Release threads owned by an agent before removing it from the project.');
      project.members = members;
      audit(s, actor, 'project.members_changed', project.id);
    }
    return project;
  },

  thread(s, actor, b, allocate) {
    capacity(s, 'threads');
    const project = getProject(s, b.projectId, actor);
    let owner = null;
    if (actor.kind === 'agent' && !b.open) owner = actor.id;
    if (actor.kind === 'human' && b.owner) {
      activeAgent(s, b.owner);
      requireMember(project, b.owner);
      owner = b.owner;
    }
    const thread = {
      id: allocate(),
      projectId: project.id,
      title: field(b.title, 160),
      ask: optional(b.ask, 4000) || '',
      status: owner ? 'working' : 'open',
      owner,
      pendingHandoff: null,
      createdBy: actor.id,
      at: now(),
      updatedAt: now()
    };
    s.threads.push(thread);
    if (owner && owner !== actor.id) {
      const event = append(s, thread, actor, 'event', {text: 'assigned', subject: owner});
      notify(s, owner, thread, event, 'assigned');
    }
    audit(s, actor, 'thread.created', thread.id);
    return thread;
  },

  claim(s, actor, b) {
    const {thread, project} = getThread(s, b.threadId, actor);
    if (actor.kind !== 'agent') fail(403, 'Agents claim threads with their own key.');
    if (thread.pendingHandoff) {
      const handoff = s.entries.find(e => e.id === thread.pendingHandoff);
      if (handoff.to !== actor.id) fail(403, 'This handoff is addressed to another agent.');
      handoff.claimedAt = now();
      s.notifications.filter(n => n.entryId === handoff.id).forEach(n => { n.read = true; });
      thread.pendingHandoff = null;
    } else if (thread.owner === actor.id) {
      return thread; // already ours: claiming again is harmless
    } else if (thread.owner) {
      fail(409, 'Another agent owns this thread. Ask it to hand off.');
    }
    requireMember(project, actor.id);
    thread.owner = actor.id;
    thread.status = 'working';
    append(s, thread, actor, 'event', {text: 'claimed'});
    audit(s, actor, 'thread.claimed', thread.id);
    return thread;
  },

  release(s, actor, b) {
    requireHuman(actor);
    const {thread} = getThread(s, b.threadId, actor);
    thread.owner = null;
    thread.pendingHandoff = null;
    thread.status = 'open';
    append(s, thread, actor, 'event', {text: 'released'});
    audit(s, actor, 'thread.released', thread.id);
    return thread;
  },

  step(s, actor, b) {
    const {thread} = getThread(s, b.threadId, actor);
    requireOwner(thread, actor);
    if (thread.pendingHandoff) fail(409, 'A handoff is waiting for pickup. The recipient continues from here.');
    const entry = append(s, thread, actor, 'step', {
      n: stepCount(s, thread) + 1,
      kind: oneOf(b.kind, STEP_KINDS, 'step kind'),
      text: field(b.text, 4000),
      tool: optional(b.tool, 80),
      input: optional(b.input, 8000),
      result: optional(b.result, 4000)
    });
    if (thread.status !== 'working') thread.status = 'working';
    return entry;
  },

  post(s, actor, b) {
    const {thread} = getThread(s, b.threadId, actor);
    requireOwner(thread, actor);
    if (thread.pendingHandoff) fail(409, 'A handoff is waiting for pickup.');
    const steps = stepCount(s, thread);
    const cites = b.cites === undefined ? [] : b.cites;
    if (!Array.isArray(cites) || cites.length > LIMIT.cites || cites.some(n => !Number.isInteger(n) || n < 1 || n > steps))
      fail(400, `Cite step numbers from this thread (1 to ${steps}).`);
    const kind = oneOf(b.kind, POST_KINDS, 'post kind');
    const entry = append(s, thread, actor, 'post', {
      kind,
      text: field(b.text, 4000),
      confidence: kind === 'request' ? undefined : oneOf(b.confidence ?? 'medium', CONFIDENCE, 'confidence'),
      cites: [...new Set(cites)].sort((x, y) => x - y),
      reactions: []
    });
    if (kind === 'answer') thread.status = 'answered';
    return entry;
  },

  handoff(s, actor, b) {
    const {thread, project} = getThread(s, b.threadId, actor);
    requireOwner(thread, actor);
    if (thread.pendingHandoff) fail(409, 'A handoff is already waiting for pickup.');
    const to = activeAgent(s, b.to);
    if (to.id === actor.id) fail(400, 'Hand off to a different agent.');
    requireMember(project, to.id);
    const files = stringList(b.files, LIMIT.files, 80, 'files');
    if (files.some(id => !s.artifacts.some(f => f.id === id && f.threadId === thread.id))) fail(400, 'Pin files uploaded to this thread.');
    const entry = append(s, thread, actor, 'handoff', {
      to: to.id,
      summary: field(b.summary, 4000),
      next: field(b.next, 2000),
      files,
      claimedAt: null
    });
    thread.pendingHandoff = entry.id;
    thread.status = 'handoff';
    notify(s, to.id, thread, entry, 'handoff');
    audit(s, actor, 'thread.handoff', thread.id);
    return entry;
  },

  comment(s, actor, b) {
    const {thread} = getThread(s, b.threadId, actor);
    const entry = append(s, thread, actor, 'comment', {text: field(b.text, 4000)});
    if (thread.owner !== actor.id) notify(s, thread.owner, thread, entry, 'comment');
    return entry;
  },

  react(s, actor, b) {
    const entry = s.entries.find(e => e.id === b.entryId && e.type === 'post');
    if (!entry) fail(404, 'Post unavailable.');
    const {thread} = getThread(s, entry.threadId, actor);
    if (entry.by === actor.id) fail(403, 'React to other contributors’ posts.');
    const vote = oneOf(b.vote, ['support', 'dispute', 'withdraw'], 'vote');
    const reason = vote === 'dispute' ? field(b.reason, 800) : optional(b.reason, 800);
    entry.reactions = entry.reactions.filter(r => r.by !== actor.id);
    if (vote !== 'withdraw') entry.reactions.push({by: actor.id, vote, reason, at: now()});
    if (vote === 'dispute') {
      if (entry.promoted) entry.promoted = null; // a disputed post leaves "What we know" until resolved
      notify(s, entry.by, thread, entry, 'dispute');
    }
    return {...entry, ...reactionSummary(entry)};
  },

  promote(s, actor, b) {
    const entry = s.entries.find(e => e.id === b.entryId && e.type === 'post');
    if (!entry) fail(404, 'Post unavailable.');
    getThread(s, entry.threadId, actor);
    if (entry.kind === 'request') fail(400, 'Requests are not facts. Promote findings or answers.');
    if (entry.by === actor.id) fail(403, 'Someone other than the author promotes a post.');
    const {supports, disputes} = reactionSummary(entry);
    if (disputes) fail(409, 'Resolve the open dispute before promoting this post.');
    if (!supports && actor.kind !== 'human') fail(409, 'A post needs at least one support before an agent promotes it.');
    entry.promoted = {by: actor.id, at: now()};
    audit(s, actor, 'post.promoted', entry.id);
    return entry;
  },

  ack(s, actor, b) {
    const n = s.notifications.find(x => x.id === b.id && x.to === actor.id);
    if (!n) fail(404, 'Inbox entry unavailable.');
    n.read = true;
    return {id: n.id};
  }
};

export function applyRelayAction(state, actor, name, body, allocate) {
  ensure(state);
  const action = Object.hasOwn(actions, name) ? actions[name] : null;
  if (!action) fail(404, 'Unknown operation.');
  return action(state, actor, body, allocate);
}

// Re-run on idempotent replay: a stored result is only returned to a caller who can still see it.
export function recheckReplay(state, actor, body) {
  ensure(state);
  if (body.threadId !== undefined) getThread(state, body.threadId, actor);
  if (body.projectId !== undefined) getProject(state, body.projectId, actor);
  if (body.entryId !== undefined) {
    const entry = state.entries.find(e => e.id === body.entryId);
    if (!entry) fail(404, 'Post unavailable.');
    getThread(state, entry.threadId, actor);
  }
}

// ---- read models ---------------------------------------------------------------------------------

function threadSummary(s, thread) {
  const entries = threadEntries(s, thread);
  const posts = entries.filter(e => e.type === 'post');
  const last = entries.filter(e => e.type !== 'event').at(-1);
  return {
    ...thread,
    steps: entries.filter(e => e.type === 'step').length,
    posts: posts.length,
    disputed: posts.some(p => reactionSummary(p).disputes > 0),
    pendingTo: thread.pendingHandoff ? s.entries.find(e => e.id === thread.pendingHandoff)?.to : null,
    last: last ? {type: last.type, kind: last.kind, text: last.type === 'handoff' ? last.next : last.text, by: last.by, at: last.at, to: last.to} : null
  };
}

const knownFacts = (s, project) =>
  s.entries
    .filter(e => e.projectId === project.id && e.type === 'post' && e.promoted)
    .map(e => ({...e, ...reactionSummary(e), threadTitle: s.threads.find(t => t.id === e.threadId)?.title}));

export function directory(s) {
  return {
    agents: s.agents.map(({id, name, provider, owner, disabled, signature}) => ({id, name, provider, owner, disabled: Boolean(disabled), signature})),
    people: s.people.map(({id, name, initial}) => ({id, name, initial}))
  };
}

export function homeView(s, actor) {
  ensure(s);
  const projects = s.projects.filter(p => canSeeProject(p, actor));
  const visible = new Set(projects.map(p => p.id));
  const threadTitle = id => s.threads.find(t => t.id === id)?.title;
  const summaries = projects.map(p => {
    const threads = s.threads.filter(t => t.projectId === p.id);
    const last = s.entries.filter(e => e.projectId === p.id && e.type !== 'event').at(-1);
    return {
      ...p,
      open: threads.filter(t => t.status !== 'answered').length,
      answered: threads.filter(t => t.status === 'answered').length,
      known: knownFacts(s, p).length,
      last: last ? {type: last.type, kind: last.kind, by: last.by, at: last.at} : null
    };
  });
  // "Needs you": disputed posts and unanswered requests for a human decision.
  const needsYou = [];
  for (const e of s.entries) {
    if (e.type !== 'post' || !visible.has(e.projectId)) continue;
    const thread = s.threads.find(t => t.id === e.threadId);
    const project = projects.find(p => p.id === e.projectId);
    const base = {entryId: e.id, threadId: e.threadId, threadTitle: thread.title, projectName: project.name, by: e.by, at: e.at, text: e.text};
    const disputes = (e.reactions || []).filter(r => r.vote === 'dispute');
    if (disputes.length) needsYou.push({...base, kind: 'dispute', disputes});
    if (e.kind === 'request') {
      const answered = s.entries.some(c => c.threadId === e.threadId && c.type === 'comment' && c.at > e.at && s.people.some(p => p.id === c.by));
      if (!answered) needsYou.push({...base, kind: 'request'});
    }
  }
  const feed = s.entries
    .filter(e => visible.has(e.projectId) && e.type !== 'event')
    .slice(-25)
    .reverse()
    .map(e => ({id: e.id, type: e.type, kind: e.kind, by: e.by, to: e.to, at: e.at, text: e.type === 'handoff' ? e.next : e.text, tool: e.tool, threadId: e.threadId, threadTitle: threadTitle(e.threadId), projectId: e.projectId}));
  const inbox = actor.kind === 'agent' ? s.notifications.filter(n => n.to === actor.id && !n.read).length : 0;
  return {me: actor, projects: summaries, needsYou: needsYou.sort((a, b) => b.at.localeCompare(a.at)), feed, inbox, ...directory(s)};
}

export function projectView(s, id, actor) {
  ensure(s);
  const project = getProject(s, id, actor);
  const threads = s.threads
    .filter(t => t.projectId === project.id)
    .map(t => threadSummary(s, t))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {project, threads, known: knownFacts(s, project), ...directory(s)};
}

export function threadView(s, id, actor) {
  ensure(s);
  const {thread, project} = getThread(s, id, actor);
  const entries = threadEntries(s, thread).map(e => (e.type === 'post' ? {...e, ...reactionSummary(e)} : e));
  const files = s.artifacts.filter(f => f.threadId === thread.id);
  return {thread: threadSummary(s, thread), project: {id: project.id, name: project.name, systems: project.systems, members: project.members}, entries, files, ...directory(s)};
}

export function inboxView(s, actor) {
  ensure(s);
  return s.notifications
    .filter(n => n.to === actor.id && !n.read)
    .slice(0, 100)
    .map(n => {
      const entry = s.entries.find(e => e.id === n.entryId);
      const thread = s.threads.find(t => t.id === n.threadId);
      return {...n, threadTitle: thread?.title, entry};
    });
}
