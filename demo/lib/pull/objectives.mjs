import {randomUUID} from 'node:crypto';
import {canRead, fail, field, hash, now} from './domain.mjs';
import {sentenceVectors} from './embeddings.mjs';

export function objectiveHints(input, text) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 12) fail(400, 'Supply up to 12 objective proposals.');
  return input.map(item => {
    const quote = field(item?.quote, 800);
    if (!text.includes(quote)) fail(400, 'Quote the source passage exactly.');
    return {quote, label: field(item.label, 160), scope: item.scope ? field(item.scope, 120) : ''};
  });
}

function passages(text) {
  return (text.match(/[^\n.!?]+(?:[.!?]+(?=\s|$)|(?=\n|$))|[^\n]+/g) || [])
    .map(line => line.trim()).filter(line => line.split(/\s+/).length >= 2).slice(0, 12)
    .map(line => ({quote: line.slice(0, 800), label: line.slice(0, 160), scope: ''}));
}

function sources(s, cases) {
  const allowed = new Set(cases.map(c => c.id));
  const rows = new Map();
  function add(caseId, id, kind, by, at, excerpts) {
    for (const {quote, label, scope} of excerpts) {
      const key = hash(JSON.stringify([caseId, id, quote, label]));
      rows.set(key, {key, caseId, sourceId: id, kind, by, at, quote, label, scope});
    }
  }
  for (const c of cases) {
    add(c.id, 'case', 'Case objective', c.creator, null, [{label: c.title, quote: c.desc.slice(0,800), scope:''}]);
    add(c.id, 'description', 'Case description', c.creator, null, passages(c.desc));
  }
  for (const h of s.handoffs) if (allowed.has(h.caseId)) {
    add(h.caseId, h.id, 'Handoff summary', h.by, h.at, h.objectives?.length ? h.objectives : passages(h.summary));
    add(h.caseId, h.id + '/next', 'Next step', h.by, h.at, passages(h.next));
  }
  for (const m of s.messages) if (allowed.has(m.caseId) && !m.handoff) {
    add(m.caseId, m.id, 'Discussion', m.by, m.at, m.objectives?.length ? m.objectives : passages(m.text));
  }
  // A reviewed passage remains attributable after an editable case description changes.
  for (const record of s.objectiveReviews || []) if (allowed.has(record.source.caseId)) {
    rows.set(record.source.key, record.source);
  }
  return rows;
}

function visibleReviews(s, cases) {
  const ids = new Set(cases.map(c => c.id));
  return (s.objectiveReviews || []).filter(r => ids.has(r.source.caseId));
}
function catalog(reviews) {
  const groups = new Map();
  for (const r of reviews) {
    if (r.state !== 'confirmed') continue;
    if (!groups.has(r.objectiveId)) groups.set(r.objectiveId, {id:r.objectiveId, label:r.label, runs:new Map()});
    const group = groups.get(r.objectiveId);
    if (!group.runs.has(r.runId)) group.runs.set(r.runId, {id:r.runId, scope:r.scope, evidence:[]});
    group.runs.get(r.runId).evidence.push({caseId:r.source.caseId, key:r.source.key, kind:r.source.kind,
      quote:r.source.quote, by:r.source.by, reviewedBy:r.reviewedBy, at:r.at, assessment:r.assessment || ''});
  }
  return [...groups.values()].map(g => ({...g, runs:[...g.runs.values()]}));
}

export function reviewObjective(s, actor, c, body) {
  const visible = s.cases.filter(item => canRead(s, item, actor));
  const source = sources(s, [c]).get(body.key);
  if (!source) fail(404, 'Objective passage unavailable.');
  const reviews = s.objectiveReviews ??= [];
  const existing = reviews.findIndex(r => r.source.key === source.key);
  const record = {source, reviewedBy:actor.id, at:now(), state:body.decision};
  if (body.decision === 'confirm') {
    const groups = catalog(visibleReviews(s, visible));
    const group = groups.find(g => g.id === body.objectiveId);
    if (body.objectiveId && !group) fail(404, 'Objective unavailable.');
    const label = group?.label || field(body.label || source.label, 160);
    const scope = body.scope === undefined ? source.scope : body.scope ? field(body.scope, 120) : '';
    const selected = group?.runs.find(r => r.id === body.runId);
    if (body.runId && !selected) fail(404, 'Occurrence unavailable for this objective.');
    const sameScope = group?.runs.filter(r => (!scope || r.scope.toLowerCase() === scope.toLowerCase()) &&
      r.evidence.some(e => e.caseId === c.id)) || [];
    if (!selected && !body.newRun && sameScope.length > 1) fail(409, 'Choose the occurrence this passage describes.');
    const run = selected || (!body.newRun && sameScope[0]);
    const assessment = body.assessment || '';
    if (!['','repeated','recheck','reused'].includes(assessment)) fail(400, 'Unknown work assessment.');
    Object.assign(record, {assessment,state:'confirmed', objectiveId:group?.id || randomUUID(), label,
      runId:run?.id || randomUUID(), scope:run ? run.scope : scope});
  } else if (body.decision !== 'dismiss') fail(400, 'Choose confirm or dismiss.');
  else record.state = 'dismissed';
  if (existing === -1) reviews.push(record);
  else reviews[existing] = record;
  return record;
}

const stop = new Set('the a an this that every all any to for on at in of it our from into against whether are was were be is has have and or work week weekly completed anything made its with as each'.split(' '));
const terms = new Map();
for (const [word, aliases] of Object.entries({
  verify:'verify verified verification check checked checking reconcile reconciled reconciliation validate validated audit confirm confirmed detect find inspect inspected',
  repair:'repair fix backfill populate insert remediate restore',
  intake:'intake submission submissions submitted incoming',
  missing:'missing missed absent gaps gap omissions omitted incomplete completeness',
  backup:'backup backups snapshot snapshots',
  register:'register ledger registry',
  deployment:'deploy deployed deployment rollout release',
  document:'document documented documentation documenting describe write'
})) for (const alias of aliases.split(' ')) terms.set(alias, word);

function features(text) {
  const words = (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) || []).filter(w => !stop.has(w));
  return new Set(words.map(w => terms.get(w) || w.replace(/s$/, '')));
}
function lexical(a,b) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const term of a) if (b.has(term)) both++;
  return both / Math.sqrt(a.size * b.size);
}
function similarity(a,b) {
  if (!a || !b) return 0;
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i] * b[i];
  return score;
}

export function caseOccurrences(s, c, actor) {
  const visible = s.cases.filter(item => canRead(s,item,actor));
  return catalog(visibleReviews(s,visible)).filter(g => g.runs.some(r => r.evidence.some(e => e.caseId === c.id)));
}

export async function objectiveView(s, c, actor, offset=0) {
  const visible = s.cases.filter(item => canRead(s,item,actor));
  const reviews = visibleReviews(s, visible);
  const byKey = new Map(reviews.map(r => [r.source.key, r]));
  const all = [...sources(s, visible).values()];
  const local = all.filter(e => e.caseId === c.id).reverse();
  const page = local.slice(offset,offset+20);
  // Prefer distinctive wording in larger boards before encoding the shortlist.
  const queries = page.map(e => features(e.label));
  const pool = all.filter(e => byKey.get(e.key)?.state === 'confirmed' || (e.caseId !== c.id && !byKey.has(e.key))).flatMap(e => {
    const review = byKey.get(e.key);
    return [...new Set([e.label, review?.label].filter(Boolean))].map(text => {
      const words = features(text);
      const priority = Math.max(0,...queries.map(q => lexical(q, words)));
      return {e,review,text,words,priority};
    });
  }).sort((a,b) => b.priority-a.priority).slice(0,240);
  const vectors = pool.length ? await sentenceVectors([...page.map(e=>e.label), ...pool.map(p=>p.text)]) : new Map();
  const entries = page.map((e,index) => {
    const review = byKey.get(e.key);
    const candidates = [];
    if (!review) for (const p of pool) {
      const words = queries[index];
      if ((words.has('repair') && p.words.has('verify')) || (words.has('verify') && p.words.has('repair'))) continue;
      const overlap = lexical(words,p.words);
      const meaning = similarity(vectors.get(e.label),vectors.get(p.text));
      const identical = e.label.toLowerCase() === p.text.toLowerCase();
      if (!identical && overlap < 0.56 && meaning < 0.73) continue;
      // A shared generic verb alone is weak evidence.
      if (!identical && meaning < 0.73 && ![...words].some(w=>p.words.has(w) && !['verify','repair','document'].includes(w))) continue;
      candidates.push({score:Math.max(overlap,meaning), objectiveId:p.review?.objectiveId, label:p.review?.label || p.text,
        caseId:p.e.caseId, quote:p.e.quote, kind:p.e.kind,
        reason:identical?'Same objective wording':overlap>=0.56?'Shared work terms':'Similar meaning'});
    }
    candidates.sort((a,b)=>b.score-a.score || Number(!!b.objectiveId)-Number(!!a.objectiveId));
    const seen = new Set();
    const matches = candidates.filter(m=>{
      const key = m.objectiveId || m.caseId;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).slice(0,3);
    return {...e, review, matches};
  });
  return {entries, total:local.length, offset, catalog:catalog(reviews)};
}
