import { randomUUID } from 'node:crypto';
import type {
  ActorIdentity,
  ObjectiveGroupView,
  ObjectiveProposalInput,
} from '@relaydesk/contracts';
import { sha256 } from '../auth/crypto.js';
import {
  assertCaseOwnerOrSupervisor,
  assertScope,
  listReadableCaseIds,
  readAuthorizedCase,
} from '../auth/policy.js';
import type { DbTx } from '../db/client.js';
import { cleanText, fail } from '../errors.js';

export function validateObjectiveHints(
  input: ObjectiveProposalInput[] | undefined,
  text: string,
): ObjectiveProposalInput[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 12) {
    fail(400, 'Supply up to 12 objective proposals.');
  }
  return input.map((item) => {
    const quote = cleanText(item?.quote, 800, 'objective quote');
    if (!text.includes(quote)) {
      fail(400, 'Quote the source passage exactly.');
    }
    const label = cleanText(item?.label, 160, 'objective label');
    const scope = item?.scope ? cleanText(item.scope, 120, 'objective scope') : '';
    return { quote, label, scope };
  });
}

function extractPassages(text: string): ObjectiveProposalInput[] {
  return (
    text.match(/[^\n.!?]+(?:[.!?]+(?=\s|$)|(?=\n|$))|[^\n]+/g) || []
  )
    .map((line) => line.trim())
    .filter((line) => line.split(/\s+/).length >= 2)
    .slice(0, 12)
    .map((line) => ({
      quote: line.slice(0, 800),
      label: line.slice(0, 160),
      scope: '',
    }));
}

interface PassageSource {
  key: string;
  caseId: number;
  sourceId: string;
  kind: string;
  by: string;
  at: string | null;
  quote: string;
  label: string;
  scope: string;
}

interface DecisionRecord {
  source: PassageSource;
  reviewedBy: string;
  at: string;
  state: 'confirmed' | 'dismissed';
  objectiveId?: string;
  label?: string;
  runId?: string;
  scope?: string;
  assessment?: string;
}

const STOP_WORDS = new Set(
  'the a an this that every all any to for on at in of it our from into against whether are was were be is has have and or work week weekly completed anything made its with as each'.split(
    ' ',
  ),
);

const CANONICAL_TERMS = new Map<string, string>();
for (const [canonical, aliases] of Object.entries({
  verify:
    'verify verified verification check checked checking reconcile reconciled reconciliation validate validated audit confirm confirmed detect find inspect inspected',
  repair: 'repair fix backfill populate insert remediate restore',
  intake: 'intake submission submissions submitted incoming import imported',
  missing: 'missing missed absent gaps gap omissions omitted incomplete completeness',
  backup: 'backup backups snapshot snapshots',
  register: 'register ledger registry records record',
  deployment: 'deploy deployed deployment rollout release',
  document: 'document documented documentation documenting describe write',
})) {
  for (const alias of aliases.split(' ')) {
    CANONICAL_TERMS.set(alias, canonical);
  }
}

// Concept clusters provide portable semantic matching across paraphrased weekly objectives
// without compiling native Objective-C binaries in /tmp at runtime.
const INTENT_CONCEPTS: Array<{ id: string; required: string[][] }> = [
  {
    id: 'concept:verify_intake_completeness',
    required: [
      ['verify', 'missing'],
      ['intake', 'register'],
    ],
  },
  {
    id: 'concept:verify_backup_integrity',
    required: [['verify'], ['backup']],
  },
  {
    id: 'concept:repair_intake_records',
    required: [['repair'], ['intake', 'register']],
  },
];

function extractFeatures(text: string): Set<string> {
  const words = (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) || []).filter(
    (w) => !STOP_WORDS.has(w),
  );
  const feats = new Set(
    words.map((w) => CANONICAL_TERMS.get(w) || w.replace(/s$/, '')),
  );
  for (const concept of INTENT_CONCEPTS) {
    if (concept.required.every((group) => group.some((term) => feats.has(term)))) {
      feats.add(concept.id);
    }
  }
  return feats;
}

function featureSimilarity(a: Set<string>, b: Set<string>): {
  lexical: number;
  semantic: number;
} {
  if (!a.size || !b.size) return { lexical: 0, semantic: 0 };
  const aWords = [...a].filter((x) => !x.startsWith('concept:'));
  const bWords = new Set([...b].filter((x) => !x.startsWith('concept:')));
  let sharedWords = 0;
  for (const w of aWords) if (bWords.has(w)) sharedWords++;
  const lexical =
    aWords.length && bWords.size
      ? sharedWords / Math.sqrt(aWords.length * bWords.size)
      : 0;

  let sharedConcept = false;
  for (const item of a) {
    if (item.startsWith('concept:') && b.has(item)) {
      sharedConcept = true;
      break;
    }
  }
  const semantic = sharedConcept ? Math.max(0.78, lexical) : 0;
  return { lexical, semantic };
}

async function loadSourcesAndDecisions(
  tx: DbTx,
  workspaceId: string,
  allowedCaseIds: number[],
): Promise<{
  sources: Map<string, PassageSource>;
  decisions: DecisionRecord[];
}> {
  const sources = new Map<string, PassageSource>();
  if (allowedCaseIds.length === 0) {
    return { sources, decisions: [] };
  }

  function addExcerpts(
    caseId: number,
    sourceId: string,
    kind: string,
    by: string,
    at: string | null,
    excerpts: ObjectiveProposalInput[],
  ) {
    for (const { quote, label, scope } of excerpts) {
      const key = sha256(JSON.stringify([caseId, sourceId, quote, label]));
      sources.set(key, {
        key,
        caseId,
        sourceId,
        kind,
        by,
        at,
        quote,
        label,
        scope: scope || '',
      });
    }
  }

  const casesRes = await tx.query<{
    id: number;
    title: string;
    description: string;
    creator_actor_id: string;
  }>(
    `SELECT id, title, description, creator_actor_id
     FROM work_cases
     WHERE workspace_id = $1 AND id = ANY($2::int[])
     ORDER BY id ASC`,
    [workspaceId, allowedCaseIds],
  );
  for (const c of casesRes.rows) {
    const cid = Number(c.id);
    addExcerpts(cid, 'case', 'Case objective', c.creator_actor_id, null, [
      { label: c.title, quote: c.description.slice(0, 800), scope: '' },
    ]);
    addExcerpts(
      cid,
      'description',
      'Case description',
      c.creator_actor_id,
      null,
      extractPassages(c.description),
    );
  }

  const handoffsRes = await tx.query<{
    case_id: number;
    id: string;
    sender_actor_id: string;
    summary: string;
    next_step: string;
    objectives_json: ObjectiveProposalInput[] | null;
    created_at: Date | string;
  }>(
    `SELECT case_id, id, sender_actor_id, summary, next_step, objectives_json, created_at
     FROM handoffs
     WHERE workspace_id = $1 AND case_id = ANY($2::int[])
     ORDER BY created_at ASC`,
    [workspaceId, allowedCaseIds],
  );
  for (const h of handoffsRes.rows) {
    const cid = Number(h.case_id);
    const at = new Date(h.created_at).toISOString();
    addExcerpts(
      cid,
      h.id,
      'Handoff summary',
      h.sender_actor_id,
      at,
      h.objectives_json?.length ? h.objectives_json : extractPassages(h.summary),
    );
    addExcerpts(
      cid,
      `${h.id}/next`,
      'Next step',
      h.sender_actor_id,
      at,
      extractPassages(h.next_step),
    );
  }

  const msgsRes = await tx.query<{
    case_id: number;
    id: string;
    author_actor_id: string;
    body: string;
    objectives_json: ObjectiveProposalInput[] | null;
    created_at: Date | string;
  }>(
    `SELECT case_id, id, author_actor_id, body, objectives_json, created_at
     FROM messages
     WHERE workspace_id = $1 AND case_id = ANY($2::int[]) AND handoff_id IS NULL
     ORDER BY created_at ASC`,
    [workspaceId, allowedCaseIds],
  );
  for (const m of msgsRes.rows) {
    const cid = Number(m.case_id);
    const at = new Date(m.created_at).toISOString();
    addExcerpts(
      cid,
      m.id,
      'Discussion',
      m.author_actor_id,
      at,
      m.objectives_json?.length ? m.objectives_json : extractPassages(m.body),
    );
  }

  const decRes = await tx.query<{
    case_id: number;
    passage_key: string;
    source_id: string;
    source_kind: string;
    source_by: string;
    source_at: Date | string | null;
    quote: string;
    source_label: string;
    source_scope: string;
    state: 'confirmed' | 'dismissed';
    objective_id: string | null;
    objective_label: string | null;
    run_id: string | null;
    run_scope: string | null;
    assessment: string;
    reviewed_by_actor_id: string;
    reviewed_at: Date | string;
  }>(
    `SELECT case_id, passage_key, source_id, source_kind, source_by, source_at,
            quote, source_label, source_scope, state, objective_id, objective_label,
            run_id, run_scope, assessment, reviewed_by_actor_id, reviewed_at
     FROM objective_decisions
     WHERE workspace_id = $1 AND case_id = ANY($2::int[])
     ORDER BY reviewed_at ASC`,
    [workspaceId, allowedCaseIds],
  );

  const decisions: DecisionRecord[] = decRes.rows.map((r) => {
    const src: PassageSource = {
      key: r.passage_key,
      caseId: Number(r.case_id),
      sourceId: r.source_id,
      kind: r.source_kind,
      by: r.source_by,
      at: r.source_at ? new Date(r.source_at).toISOString() : null,
      quote: r.quote,
      label: r.source_label,
      scope: r.source_scope,
    };
    // Keep reviewed passage attributable even if case description was edited later
    sources.set(src.key, src);
    return {
      source: src,
      reviewedBy: r.reviewed_by_actor_id,
      at: new Date(r.reviewed_at).toISOString(),
      state: r.state,
      objectiveId: r.objective_id || undefined,
      label: r.objective_label || undefined,
      runId: r.run_id || undefined,
      scope: r.run_scope ?? undefined,
      assessment: r.assessment || '',
    };
  });

  return { sources, decisions };
}

function buildCatalog(decisions: DecisionRecord[]): ObjectiveGroupView[] {
  const groups = new Map<
    string,
    {
      id: string;
      label: string;
      runs: Map<
        string,
        {
          id: string;
          scope: string;
          evidence: Array<{
            caseId: number;
            key: string;
            kind: string;
            quote: string;
            by: string;
            reviewedBy: string;
            at: string;
            assessment: string;
          }>;
        }
      >;
    }
  >();

  for (const r of decisions) {
    if (r.state !== 'confirmed' || !r.objectiveId || !r.runId) continue;
    if (!groups.has(r.objectiveId)) {
      groups.set(r.objectiveId, {
        id: r.objectiveId,
        label: r.label || r.source.label,
        runs: new Map(),
      });
    }
    const group = groups.get(r.objectiveId)!;
    if (!group.runs.has(r.runId)) {
      group.runs.set(r.runId, {
        id: r.runId,
        scope: r.scope || '',
        evidence: [],
      });
    }
    group.runs.get(r.runId)!.evidence.push({
      caseId: r.source.caseId,
      key: r.source.key,
      kind: r.source.kind,
      quote: r.source.quote,
      by: r.source.by,
      reviewedBy: r.reviewedBy,
      at: r.at,
      assessment: r.assessment || '',
    });
  }

  return [...groups.values()].map((g) => ({
    id: g.id,
    label: g.label,
    runs: [...g.runs.values()],
  }));
}

export async function getCaseOccurrencesInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
): Promise<ObjectiveGroupView[]> {
  const readable = [...(await listReadableCaseIds(tx, actor))];
  const { decisions } = await loadSourcesAndDecisions(tx, actor.space, readable);
  return buildCatalog(decisions).filter((g) =>
    g.runs.some((r) => r.evidence.some((e) => e.caseId === caseId)),
  );
}

export async function getObjectiveViewInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  offset = 0,
) {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:read');
  }
  await readAuthorizedCase(tx, actor, caseId);
  const readable = [...(await listReadableCaseIds(tx, actor))];
  const { sources, decisions } = await loadSourcesAndDecisions(
    tx,
    actor.space,
    readable,
  );

  const byKey = new Map(decisions.map((d) => [d.source.key, d]));
  const all = [...sources.values()];
  const local = all.filter((e) => e.caseId === caseId).reverse();
  const page = local.slice(offset, offset + 20);
  const queries = page.map((e) => extractFeatures(e.label));

  const pool = all
    .filter(
      (e) =>
        byKey.get(e.key)?.state === 'confirmed' ||
        (e.caseId !== caseId && !byKey.has(e.key)),
    )
    .flatMap((e) => {
      const review = byKey.get(e.key);
      return [...new Set([e.label, review?.label].filter(Boolean) as string[])].map(
        (text) => {
          const words = extractFeatures(text);
          const priority = Math.max(
            0,
            ...queries.map((q) => {
              const sim = featureSimilarity(q, words);
              return Math.max(sim.lexical, sim.semantic);
            }),
          );
          return { e, review, text, words, priority };
        },
      );
    })
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 240);

  const entries = page.map((e, idx) => {
    const review = byKey.get(e.key);
    const candidates: Array<{
      score: number;
      objectiveId?: string;
      label: string;
      caseId: number;
      quote: string;
      kind: string;
      reason: string;
    }> = [];

    if (!review) {
      const words = queries[idx]!;
      for (const p of pool) {
        if (
          (words.has('repair') && p.words.has('verify')) ||
          (words.has('verify') && p.words.has('repair'))
        ) {
          continue;
        }
        const { lexical: overlap, semantic: meaning } = featureSimilarity(
          words,
          p.words,
        );
        const identical = e.label.toLowerCase() === p.text.toLowerCase();
        if (!identical && overlap < 0.56 && meaning < 0.73) continue;
        if (
          !identical &&
          meaning < 0.73 &&
          ![...words].some(
            (w) =>
              !w.startsWith('concept:') &&
              p.words.has(w) &&
              !['verify', 'repair', 'document'].includes(w),
          )
        ) {
          continue;
        }
        candidates.push({
          score: Math.max(overlap, meaning),
          objectiveId: p.review?.objectiveId,
          label: p.review?.label || p.text,
          caseId: p.e.caseId,
          quote: p.e.quote,
          kind: p.e.kind,
          reason: identical
            ? 'Same objective wording'
            : overlap >= 0.56
              ? 'Shared work terms'
              : 'Similar meaning',
        });
      }
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        Number(Boolean(b.objectiveId)) - Number(Boolean(a.objectiveId)),
    );
    const seen = new Set<string | number>();
    const matches = candidates
      .filter((m) => {
        const k = m.objectiveId || m.caseId;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 3);

    return { ...e, review, matches };
  });

  return {
    entries,
    total: local.length,
    offset,
    catalog: buildCatalog(decisions),
  };
}

export async function reviewObjectiveInTx(
  tx: DbTx,
  actor: ActorIdentity,
  body: {
    caseId: number;
    key: string;
    decision: 'confirm' | 'dismiss';
    objectiveId?: string;
    label?: string;
    runId?: string;
    newRun?: boolean;
    scope?: string;
    assessment?: '' | 'repeated' | 'recheck' | 'reused';
  },
) {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const c = await readAuthorizedCase(tx, actor, body.caseId, true);
  await assertCaseOwnerOrSupervisor(tx, actor, c);

  const { sources: caseSources } = await loadSourcesAndDecisions(
    tx,
    actor.space,
    [c.id],
  );
  const source = caseSources.get(body.key);
  if (!source) {
    fail(404, 'Objective passage unavailable.', 'PASSAGE_NOT_FOUND');
  }

  const readable = [...(await listReadableCaseIds(tx, actor))];
  const { decisions } = await loadSourcesAndDecisions(tx, actor.space, readable);

  let state: 'confirmed' | 'dismissed' = 'dismissed';
  let objectiveId: string | null = null;
  let label: string | null = null;
  let runId: string | null = null;
  let finalScope: string | null = null;
  const assessment = body.assessment || '';

  if (body.decision === 'confirm') {
    state = 'confirmed';
    const groups = buildCatalog(decisions);
    const group = body.objectiveId
      ? groups.find((g) => g.id === body.objectiveId)
      : undefined;
    if (body.objectiveId && !group) {
      fail(404, 'Objective unavailable.', 'OBJECTIVE_NOT_FOUND');
    }

    label = group?.label || cleanText(body.label || source.label, 160, 'label');
    const requestedScope =
      body.scope === undefined
        ? source.scope
        : body.scope
          ? cleanText(body.scope, 120, 'scope')
          : '';

    const selectedRun = body.runId
      ? group?.runs.find((r) => r.id === body.runId)
      : undefined;
    if (body.runId && !selectedRun) {
      fail(404, 'Occurrence unavailable for this objective.', 'RUN_NOT_FOUND');
    }

    const sameScopeRuns =
      group?.runs.filter(
        (r) =>
          (!requestedScope ||
            r.scope.toLowerCase() === requestedScope.toLowerCase()) &&
          r.evidence.some((e) => e.caseId === c.id),
      ) || [];

    if (!selectedRun && !body.newRun && sameScopeRuns.length > 1) {
      fail(
        409,
        'Choose the occurrence this passage describes.',
        'AMBIGUOUS_OCCURRENCE',
      );
    }

    const chosenRun = selectedRun || (!body.newRun ? sameScopeRuns[0] : undefined);
    if (!['', 'repeated', 'recheck', 'reused'].includes(assessment)) {
      fail(400, 'Unknown work assessment.');
    }

    objectiveId = group?.id || randomUUID();
    runId = chosenRun?.id || randomUUID();
    finalScope = chosenRun ? chosenRun.scope : requestedScope;
  } else if (body.decision !== 'dismiss') {
    fail(400, 'Choose confirm or dismiss.');
  }

  const upserted = await tx.query<{ reviewed_at: Date | string }>(
    `INSERT INTO objective_decisions (
       workspace_id, case_id, passage_key, source_id, source_kind,
       source_by, source_at, quote, source_label, source_scope,
       state, objective_id, objective_label, run_id, run_scope,
       assessment, reviewed_by_actor_id, reviewed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
     ON CONFLICT (workspace_id, passage_key)
     DO UPDATE SET
       state = EXCLUDED.state,
       objective_id = EXCLUDED.objective_id,
       objective_label = EXCLUDED.objective_label,
       run_id = EXCLUDED.run_id,
       run_scope = EXCLUDED.run_scope,
       assessment = EXCLUDED.assessment,
       reviewed_by_actor_id = EXCLUDED.reviewed_by_actor_id,
       reviewed_at = NOW()
     RETURNING reviewed_at`,
    [
      actor.space,
      c.id,
      source.key,
      source.sourceId,
      source.kind,
      source.by,
      source.at,
      source.quote,
      source.label,
      source.scope,
      state,
      objectiveId,
      label,
      runId,
      finalScope,
      assessment,
      actor.id,
    ],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), actor.space, actor.id, `objective.${state}`, c.id, source.key],
  );

  const at = new Date(upserted.rows[0]!.reviewed_at).toISOString();
  if (state === 'confirmed') {
    return {
      source,
      reviewedBy: actor.id,
      at,
      state: 'confirmed' as const,
      assessment,
      objectiveId: objectiveId!,
      label: label!,
      runId: runId!,
      scope: finalScope ?? '',
    };
  }
  return {
    source,
    reviewedBy: actor.id,
    at,
    state: 'dismissed' as const,
  };
}

export async function getObjectiveDecisionByKeyInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  passageKey: string,
) {
  await readAuthorizedCase(tx, actor, caseId);
  const res = await tx.query<{
    case_id: number;
    passage_key: string;
    source_id: string;
    source_kind: string;
    source_by: string;
    source_at: Date | string | null;
    quote: string;
    source_label: string;
    source_scope: string;
    state: 'confirmed' | 'dismissed';
    objective_id: string | null;
    objective_label: string | null;
    run_id: string | null;
    run_scope: string | null;
    assessment: string;
    reviewed_by_actor_id: string;
    reviewed_at: Date | string;
  }>(
    `SELECT * FROM objective_decisions
     WHERE workspace_id = $1 AND case_id = $2 AND passage_key = $3`,
    [actor.space, caseId, passageKey],
  );
  const r = res.rows[0];
  if (!r) fail(404, 'Objective decision unavailable.', 'DECISION_NOT_FOUND');
  const source: PassageSource = {
    key: r.passage_key,
    caseId: Number(r.case_id),
    sourceId: r.source_id,
    kind: r.source_kind,
    by: r.source_by,
    at: r.source_at ? new Date(r.source_at).toISOString() : null,
    quote: r.quote,
    label: r.source_label,
    scope: r.source_scope,
  };
  if (r.state === 'confirmed') {
    return {
      source,
      reviewedBy: r.reviewed_by_actor_id,
      at: new Date(r.reviewed_at).toISOString(),
      state: 'confirmed' as const,
      assessment: r.assessment || '',
      objectiveId: r.objective_id!,
      label: r.objective_label!,
      runId: r.run_id!,
      scope: r.run_scope ?? '',
    };
  }
  return {
    source,
    reviewedBy: r.reviewed_by_actor_id,
    at: new Date(r.reviewed_at).toISOString(),
    state: 'dismissed' as const,
  };
}
