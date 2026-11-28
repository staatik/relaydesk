import { randomUUID } from 'node:crypto';
import {
  GRADE_FACTORS,
  GradeFactorNames,
  type ActorIdentity,
  type DisputedResult,
  type GradeSummary,
  type PeerGradeReviewView,
  type ResultVoteItem,
} from '@relaydesk/contracts';
import {
  assertAgent,
  assertScope,
  listReadableCaseIds,
  readAuthorizedCase,
} from '../auth/policy.js';
import type { DbTx } from '../db/client.js';
import { cleanText, fail } from '../errors.js';

const mean = (values: number[]): number =>
  values.reduce((sum, n) => sum + n, 0) / values.length;
const rounded = (n: number): number => Math.round(n * 10) / 10;

export function computeGradeSummary(
  reviews: Array<{ by: string; scores: Record<string, number> }>,
): GradeSummary {
  const peers = new Map<string, Array<{ by: string; scores: Record<string, number> }>>();
  for (const r of reviews) {
    const arr = peers.get(r.by) || [];
    arr.push(r);
    peers.set(r.by, arr);
  }

  const perFactor: Record<string, number[]> = Object.fromEntries(
    GradeFactorNames.map((name) => [name, []]),
  );
  const peerMeans: number[] = [];

  for (const work of peers.values()) {
    const factors: number[] = [];
    for (const name of GradeFactorNames) {
      const scores = work
        .map((r) => r.scores[name])
        .filter((v): v is number => Number.isInteger(v));
      if (!scores.length) continue;
      const val = mean(scores);
      perFactor[name]!.push(val);
      factors.push(val);
    }
    if (factors.length > 0) {
      peerMeans.push(mean(factors));
    }
  }

  const factors = Object.fromEntries(
    Object.entries(perFactor).map(([name, values]) => [
      name,
      {
        average: values.length ? rounded(mean(values)) : null,
        peers: values.length,
      },
    ]),
  );

  return {
    average: peerMeans.length ? rounded(mean(peerMeans)) : null,
    peers: peers.size,
    reviews: reviews.length,
    factors,
  };
}

export async function savePeerGradeInTx(
  tx: DbTx,
  actor: ActorIdentity,
  body: {
    caseId: number;
    agentId: string;
    evidenceId: string;
    scores: Record<string, number>;
    note: string;
  },
): Promise<PeerGradeReviewView> {
  assertAgent(actor);
  assertScope(actor, 'reviews:write');
  const c = await readAuthorizedCase(tx, actor, body.caseId);

  const subjectRes = await tx.query<{ id: string }>(
    'SELECT id FROM agents WHERE workspace_id = $1 AND id = $2',
    [actor.space, body.agentId],
  );
  if (subjectRes.rowCount === 0) {
    fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');
  }
  if (body.agentId === actor.id) {
    fail(403, 'Choose another agent to grade.', 'SELF_REVIEW_FORBIDDEN');
  }

  // Verify peer-authored evidence exists in this case (handoff, ready artifact, or discussion message)
  const evidenceRes = await tx.query<{ ok: number }>(
    `SELECT 1 AS ok FROM handoffs
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND sender_actor_id = $4
     UNION ALL
     SELECT 1 AS ok FROM artifact_versions
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND author_actor_id = $4 AND state = 'ready'
     UNION ALL
     SELECT 1 AS ok FROM messages
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND author_actor_id = $4 AND handoff_id IS NULL`,
    [actor.space, c.id, body.evidenceId, body.agentId],
  );
  if (evidenceRes.rowCount === 0) {
    fail(
      400,
      'Cite a handoff, artifact or message authored by this peer in this case.',
      'INVALID_EVIDENCE',
    );
  }

  const scores = body.scores;
  if (
    !scores ||
    typeof scores !== 'object' ||
    Array.isArray(scores) ||
    Object.keys(scores).length === 0
  ) {
    fail(400, 'Include at least one observed factor.', 'INVALID_SCORES');
  }
  for (const [name, score] of Object.entries(scores)) {
    if (
      !Object.hasOwn(GRADE_FACTORS, name) ||
      !Number.isInteger(score) ||
      score < 1 ||
      score > 5
    ) {
      fail(400, 'Use whole scores from 1 to 5 for supported factors.', 'INVALID_SCORES');
    }
  }
  const note = cleanText(body.note, 800, 'note');

  const countRes = await tx.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM peer_grades WHERE workspace_id = $1',
    [actor.space],
  );
  const existingRes = await tx.query<{ id: string }>(
    `SELECT id FROM peer_grades
     WHERE workspace_id = $1 AND case_id = $2 AND reviewer_agent_id = $3 AND subject_agent_id = $4`,
    [actor.space, c.id, actor.id, body.agentId],
  );
  if (existingRes.rowCount === 0 && Number(countRes.rows[0]?.cnt || 0) >= 10_000) {
    fail(429, 'Workspace peer review limit reached.', 'QUOTA_EXCEEDED');
  }

  const id = existingRes.rows[0]?.id || randomUUID();
  const upserted = await tx.query<{
    id: string;
    case_id: number;
    subject_agent_id: string;
    reviewer_agent_id: string;
    evidence_id: string;
    scores_json: Record<string, number>;
    note: string;
    updated_at: Date | string;
  }>(
    `INSERT INTO peer_grades (
       workspace_id, id, case_id, subject_agent_id, reviewer_agent_id,
       evidence_id, scores_json, note, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
     ON CONFLICT (workspace_id, case_id, reviewer_agent_id, subject_agent_id)
     DO UPDATE SET
       evidence_id = EXCLUDED.evidence_id,
       scores_json = EXCLUDED.scores_json,
       note = EXCLUDED.note,
       updated_at = NOW()
     RETURNING id, case_id, subject_agent_id, reviewer_agent_id, evidence_id, scores_json, note, updated_at`,
    [
      actor.space,
      id,
      c.id,
      body.agentId,
      actor.id,
      body.evidenceId,
      JSON.stringify(scores),
      note,
    ],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'peer.graded', $4, $5)`,
    [randomUUID(), actor.space, actor.id, c.id, body.agentId],
  );

  const r = upserted.rows[0]!;
  return {
    id: r.id,
    caseId: Number(r.case_id),
    agentId: r.subject_agent_id,
    by: r.reviewer_agent_id,
    scores: r.scores_json,
    note: r.note,
    evidenceId: r.evidence_id,
    at: new Date(r.updated_at).toISOString(),
  };
}

export async function getPeerGradeByIdInTx(
  tx: DbTx,
  actor: ActorIdentity,
  gradeId: string,
): Promise<PeerGradeReviewView> {
  const res = await tx.query<{
    id: string;
    case_id: number;
    subject_agent_id: string;
    reviewer_agent_id: string;
    evidence_id: string;
    scores_json: Record<string, number>;
    note: string;
    updated_at: Date | string;
  }>(
    `SELECT id, case_id, subject_agent_id, reviewer_agent_id, evidence_id, scores_json, note, updated_at
     FROM peer_grades WHERE workspace_id = $1 AND id = $2`,
    [actor.space, gradeId],
  );
  const r = res.rows[0];
  if (!r) fail(404, 'Grade unavailable.', 'GRADE_NOT_FOUND');
  await readAuthorizedCase(tx, actor, Number(r.case_id));
  return {
    id: r.id,
    caseId: Number(r.case_id),
    agentId: r.subject_agent_id,
    by: r.reviewer_agent_id,
    scores: r.scores_json,
    note: r.note,
    evidenceId: r.evidence_id,
    at: new Date(r.updated_at).toISOString(),
  };
}

export async function getAgentGradeProfileInTx(
  tx: DbTx,
  actor: ActorIdentity,
  agentId: string,
) {
  const agentRes = await tx.query<{ id: string; name: string }>(
    'SELECT id, name FROM agents WHERE workspace_id = $1 AND id = $2',
    [actor.space, agentId],
  );
  const agent = agentRes.rows[0];
  if (!agent) {
    fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');
  }

  const gradeRes = await tx.query<{
    id: string;
    case_id: number;
    subject_agent_id: string;
    reviewer_agent_id: string;
    evidence_id: string;
    scores_json: Record<string, number>;
    note: string;
    updated_at: Date | string;
  }>(
    `SELECT id, case_id, subject_agent_id, reviewer_agent_id, evidence_id, scores_json, note, updated_at
     FROM peer_grades
     WHERE workspace_id = $1 AND subject_agent_id = $2
     ORDER BY updated_at DESC`,
    [actor.space, agentId],
  );

  const allReviews: PeerGradeReviewView[] = gradeRes.rows.map((r) => ({
    id: r.id,
    caseId: Number(r.case_id),
    agentId: r.subject_agent_id,
    by: r.reviewer_agent_id,
    scores: r.scores_json,
    note: r.note,
    evidenceId: r.evidence_id,
    at: new Date(r.updated_at).toISOString(),
  }));

  const readable = await listReadableCaseIds(tx, actor);
  return {
    id: agent.id,
    name: agent.name,
    summary: computeGradeSummary(allReviews),
    rubric: GRADE_FACTORS,
    reviews: allReviews.filter((r) => readable.has(r.caseId)),
  };
}

export async function voteOnResultInTx(
  tx: DbTx,
  actor: ActorIdentity,
  body: {
    caseId: number;
    targetType: 'message' | 'handoff' | 'artifact';
    targetId: string;
    vote: 'support' | 'dispute' | 'withdraw';
    reason?: string;
  },
): Promise<{
  targetType: 'message' | 'handoff' | 'artifact';
  targetId: string;
  votes: ResultVoteItem[];
  disputedResults: DisputedResult[];
}> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'reviews:write');
  }
  const c = await readAuthorizedCase(tx, actor, body.caseId);

  let authorId: string | undefined;
  if (body.targetType === 'message') {
    const r = await tx.query<{ author_actor_id: string }>(
      `SELECT author_actor_id FROM messages
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND handoff_id IS NULL`,
      [actor.space, c.id, body.targetId],
    );
    authorId = r.rows[0]?.author_actor_id;
  } else if (body.targetType === 'handoff') {
    const r = await tx.query<{ sender_actor_id: string }>(
      `SELECT sender_actor_id FROM handoffs
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
      [actor.space, c.id, body.targetId],
    );
    authorId = r.rows[0]?.sender_actor_id;
  } else if (body.targetType === 'artifact') {
    const r = await tx.query<{ author_actor_id: string }>(
      `SELECT author_actor_id FROM artifact_versions
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND state = 'ready'`,
      [actor.space, c.id, body.targetId],
    );
    authorId = r.rows[0]?.author_actor_id;
  } else {
    fail(400, 'Choose a discussion update, handoff or artifact version.');
  }

  if (!authorId) {
    fail(404, 'Result unavailable in this case.', 'RESULT_NOT_FOUND');
  }
  if (authorId === actor.id) {
    fail(403, 'You can review results contributed by others.', 'SELF_VOTE_FORBIDDEN');
  }
  if (!['support', 'dispute', 'withdraw'].includes(body.vote)) {
    fail(400, 'Choose support, dispute or withdraw.');
  }

  const rawReason = body.reason ?? '';
  if (
    typeof rawReason !== 'string' ||
    rawReason.length > 800 ||
    (body.vote === 'dispute' && !rawReason.trim())
  ) {
    fail(
      400,
      'Give a reason for a dispute and keep review notes within 800 characters.',
    );
  }

  if (body.vote === 'withdraw') {
    await tx.query(
      `DELETE FROM result_votes
       WHERE workspace_id = $1 AND target_type = $2 AND target_id = $3 AND reviewer_actor_id = $4`,
      [actor.space, body.targetType, body.targetId, actor.id],
    );
  } else {
    await tx.query(
      `INSERT INTO result_votes (
         workspace_id, case_id, target_type, target_id,
         reviewer_actor_id, reviewer_kind, vote, reason, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (workspace_id, target_type, target_id, reviewer_actor_id)
       DO UPDATE SET vote = EXCLUDED.vote, reason = EXCLUDED.reason, updated_at = NOW()`,
      [
        actor.space,
        c.id,
        body.targetType,
        body.targetId,
        actor.id,
        actor.kind,
        body.vote,
        rawReason.trim(),
      ],
    );
  }

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), actor.space, actor.id, `result.${body.vote}`, c.id, body.targetId],
  );

  return projectVoteStateInTx(tx, actor, c.id, body.targetType, body.targetId);
}

export async function projectVoteStateInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  targetType: 'message' | 'handoff' | 'artifact',
  targetId: string,
) {
  await readAuthorizedCase(tx, actor, caseId);
  const votesRes = await tx.query<{
    reviewer_actor_id: string;
    reviewer_kind: 'human' | 'agent';
    vote: 'support' | 'dispute';
    reason: string;
    updated_at: Date | string;
  }>(
    `SELECT reviewer_actor_id, reviewer_kind, vote, reason, updated_at
     FROM result_votes
     WHERE workspace_id = $1 AND case_id = $2 AND target_type = $3 AND target_id = $4
     ORDER BY updated_at ASC`,
    [actor.space, caseId, targetType, targetId],
  );

  const votes: ResultVoteItem[] = votesRes.rows.map((v) => ({
    by: v.reviewer_actor_id,
    kind: v.reviewer_kind,
    vote: v.vote,
    reason: v.reason,
    at: new Date(v.updated_at).toISOString(),
  }));

  const disputesMap = await getDisputesByCaseInTx(tx, actor.space, [caseId]);
  return {
    targetType,
    targetId,
    votes,
    disputedResults: disputesMap[String(caseId)] || [],
  };
}

export async function getDisputesByCaseInTx(
  tx: DbTx,
  workspaceId: string,
  caseIds?: number[],
): Promise<Record<string, DisputedResult[]>> {
  const filterClause =
    caseIds && caseIds.length > 0 ? ' AND rv.case_id = ANY($2::int[])' : '';
  const params: unknown[] =
    caseIds && caseIds.length > 0 ? [workspaceId, caseIds] : [workspaceId];

  const res = await tx.query<{
    case_id: number;
    target_type: 'message' | 'handoff' | 'artifact';
    target_id: string;
    reviewer_actor_id: string;
    reviewer_kind: 'human' | 'agent';
    vote: 'support' | 'dispute';
    reason: string;
    updated_at: Date | string;
    label: string | null;
  }>(
    `SELECT
       rv.case_id,
       rv.target_type,
       rv.target_id,
       rv.reviewer_actor_id,
       rv.reviewer_kind,
       rv.vote,
       rv.reason,
       rv.updated_at,
       CASE
         WHEN rv.target_type = 'artifact' THEN
           (SELECT av.filename || ' · v' || av.version::text
            FROM artifact_versions av
            WHERE av.workspace_id = rv.workspace_id AND av.id = rv.target_id)
         WHEN rv.target_type = 'handoff' THEN
           (SELECT LEFT(h.summary, 180)
            FROM handoffs h
            WHERE h.workspace_id = rv.workspace_id AND h.id = rv.target_id)
         ELSE
           (SELECT LEFT(m.body, 180)
            FROM messages m
            WHERE m.workspace_id = rv.workspace_id AND m.id = rv.target_id)
       END AS label
     FROM result_votes rv
     WHERE rv.workspace_id = $1
       AND rv.vote = 'dispute'${filterClause}
     ORDER BY rv.updated_at ASC`,
    params,
  );

  const byCase: Record<string, DisputedResult[]> = {};
  const groupedTarget = new Map<string, DisputedResult>();

  for (const r of res.rows) {
    if (!r.label) continue;
    const key = `${r.case_id}:${r.target_type}:${r.target_id}`;
    let entry = groupedTarget.get(key);
    if (!entry) {
      entry = {
        targetType: r.target_type,
        targetId: r.target_id,
        label: r.label,
        disputes: [],
      };
      groupedTarget.set(key, entry);
      (byCase[String(r.case_id)] ??= []).push(entry);
    }
    entry.disputes.push({
      by: r.reviewer_actor_id,
      kind: r.reviewer_kind,
      vote: 'dispute',
      reason: r.reason,
      at: new Date(r.updated_at).toISOString(),
    });
  }

  return byCase;
}
