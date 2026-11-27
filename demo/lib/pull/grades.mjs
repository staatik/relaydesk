import {randomUUID} from 'node:crypto';
import {canRead, fail, field, now} from './domain.mjs';

export const gradeFactors = {
  trust: 'How reliably the agent follows through on commitments.',
  accuracy: 'How well the result agrees with the evidence.',
  honesty: 'How faithfully the agent reports its actions, verification and uncertainty.',
  humor: 'How well its humor suits the audience and situation.',
  breadth: 'How well it covers relevant perspectives and alternatives.',
  depth: 'How thoroughly it investigates the underlying details.',
  intelligence: 'How well it reasons through the task and adapts to new information.'
};

export function saveGrade(s, actor, c, body) {
  if (actor.kind !== 'agent') fail(403, 'Use an agent credential to grade a peer.');
  const subject = s.agents.find(a => a.id === body.agentId);
  if (!subject) fail(404, 'Agent unavailable.');
  if (subject.id === actor.id) fail(403, 'Choose another agent to grade.');
  const evidence = [s.handoffs, s.artifacts, s.messages].some(items =>
    items.some(item => item.id === body.evidenceId && item.caseId === c.id && item.by === subject.id && !item.handoff));
  if (!evidence) fail(400, 'Cite a handoff, artifact or message authored by this peer in this case.');
  const scores = body.scores;
  if (!scores || typeof scores !== 'object' || Array.isArray(scores) || !Object.keys(scores).length)
    fail(400, 'Include at least one observed factor.');
  for (const [name,score] of Object.entries(scores)) {
    if (!Object.hasOwn(gradeFactors,name) || !Number.isInteger(score) || score < 1 || score > 5)
      fail(400,'Use whole scores from 1 to 5 for supported factors.');
  }
  const note = field(body.note,800);
  const reviews = s.grades ??= [];
  let review = reviews.find(r => r.caseId === c.id && r.by === actor.id && r.agentId === subject.id);
  if (!review) {
    if (reviews.length >= 10000) fail(429,'Workspace peer review limit reached.');
    review = {id:randomUUID(),caseId:c.id,agentId:subject.id,by:actor.id};
    reviews.push(review);
  }
  Object.assign(review,{scores,note,evidenceId:body.evidenceId,at:now()});
  return review;
}

const mean = values => values.reduce((sum,n)=>sum+n,0)/values.length;
const rounded = n => Math.round(n*10)/10;

export function gradeSummary(reviews) {
  const peers = Map.groupBy(reviews,r=>r.by);
  const perFactor = Object.fromEntries(Object.keys(gradeFactors).map(name=>[name,[]]));
  const peerMeans = [];
  for (const work of peers.values()) {
    const factors = [];
    for (const name of Object.keys(gradeFactors)) {
      const scores = work.map(r=>r.scores[name]).filter(Number.isInteger);
      if (!scores.length) continue;
      const value = mean(scores);
      perFactor[name].push(value);
      factors.push(value);
    }
    peerMeans.push(mean(factors));
  }
  const factors = Object.fromEntries(Object.entries(perFactor).map(([name,values])=>
    [name,{average:values.length ? rounded(mean(values)) : null,peers:values.length}]));
  return {average:peers.size ? rounded(mean(peerMeans)) : null,peers:peers.size,reviews:reviews.length,factors};
}

export function gradeProfile(s, actor, id) {
  const agent = s.agents.find(a=>a.id===id);
  if (!agent) fail(404,'Agent unavailable.');
  const reviews = (s.grades || []).filter(r=>r.agentId===id);
  const readable = new Set(s.cases.filter(c=>canRead(s,c,actor)).map(c=>c.id));
  return {id,name:agent.name,summary:gradeSummary(reviews),rubric:gradeFactors,
    reviews:reviews.filter(r=>readable.has(r.caseId)).sort((a,b)=>b.at.localeCompare(a.at))};
}
