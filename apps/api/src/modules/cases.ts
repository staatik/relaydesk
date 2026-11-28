import { randomUUID } from 'node:crypto';
import {
  CaseTypes,
  GRADE_FACTORS,
  type ActorIdentity,
  type AgentView,
  type ArtifactView,
  type AuditEntryView,
  type BoardResponse,
  type CaseDetailResponse,
  type CaseGrantView,
  type CaseSummary,
  type HandoffView,
  type InboxEntryView,
  type MessageView,
  type ObjectiveProposalInput,
  type PeerGradeReviewView,
  type PersonView,
  type ResultVoteItem,
  type TrustBoundary,
} from '@relaydesk/contracts';
import {
  assertAgent,
  assertCanManageCaseGrants,
  assertCaseOwnerOrSupervisor,
  assertHuman,
  assertScope,
  getActiveAgentOrFail,
  managesAgent,
  readAuthorizedCase,
  type CaseRow,
} from '../auth/policy.js';
import type { AppConfig } from '../config.js';
import type { DbClient, DbTx } from '../db/client.js';
import { cleanText, fail } from '../errors.js';
import { getCaseOccurrencesInTx, validateObjectiveHints } from './objectives.js';
import { computeGradeSummary, getDisputesByCaseInTx } from './reviews.js';

export const CASE_TRUST_BOUNDARY: TrustBoundary = {
  verifiedSystemFields: [
    'id',
    'uuid',
    'revision',
    'creator',
    'agent',
    'stage',
    'createdAt',
    'updatedAt',
    'artifacts[].id',
    'artifacts[].version',
    'artifacts[].sha256',
    'artifacts[].size',
    'artifacts[].by',
  ],
  untrustedContentFields: [
    'title',
    'desc',
    'messages[].text',
    'handoffs[].summary',
    'handoffs[].next',
    'artifacts[].name',
    'disputedResults[].disputes[].reason',
  ],
};

export const INBOX_TRUST_BOUNDARY: TrustBoundary = {
  verifiedSystemFields: ['id', 'caseId', 'by', 'to', 'handoff', 'at'],
  untrustedContentFields: ['text', 'disputedResults[].disputes[].reason'],
};

export async function saveAgentInTx(
  tx: DbTx,
  config: AppConfig,
  actor: ActorIdentity,
  body: {
    id?: string;
    name: string;
    provider: string;
    owner: string;
    signature?: string;
  },
): Promise<AgentView> {
  assertHuman(actor);
  const name = cleanText(body.name, 60, 'agent name');
  const provider = cleanText(body.provider, 60, 'provider');

  const ownerMem = await tx.query<{ principal_id: string }>(
    `SELECT principal_id FROM memberships
     WHERE workspace_id = $1 AND principal_id = $2 AND disabled = FALSE`,
    [actor.space, body.owner],
  );
  if (ownerMem.rowCount === 0) {
    fail(400, 'Unknown supervisor.', 'UNKNOWN_SUPERVISOR');
  }

  let signature: string | null | undefined = undefined;
  if (body.signature !== undefined) {
    if (typeof body.signature !== 'string' || body.signature.length > 160) {
      fail(400, 'Use a signature of up to 160 characters.');
    }
    signature = body.signature.replace(/\s+/g, ' ').trim();
  }

  let agentId = body.id?.trim() || '';
  if (agentId) {
    const existingRes = await tx.query<{
      id: string;
      owner_principal_id: string;
      signature: string | null;
    }>(
      `SELECT id, owner_principal_id, signature
       FROM agents
       WHERE workspace_id = $1 AND id = $2
       FOR UPDATE`,
      [actor.space, agentId],
    );
    const existing = existingRes.rows[0];
    if (existing) {
      if (existing.owner_principal_id !== actor.id) {
        fail(403, 'Supervisor access required.', 'SUPERVISOR_FORBIDDEN');
      }
      if (body.owner !== existing.owner_principal_id) {
        fail(
          403,
          'Initiate an ownership transfer so the receiving supervisor can accept and rotate credentials.',
          'TRANSFER_ACCEPTANCE_REQUIRED',
        );
      }
      const nextSig = signature !== undefined ? signature : existing.signature;
      await tx.query(
        `UPDATE agents
         SET name = $3, provider = $4, signature = $5
         WHERE workspace_id = $1 AND id = $2`,
        [actor.space, agentId, name, provider, nextSig],
      );
      await tx.query(
        `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id)
         VALUES ($1, $2, $3, 'agent.saved', $4)`,
        [randomUUID(), actor.space, actor.id, agentId],
      );
      return getAgentViewByIdInTx(tx, actor.space, agentId);
    }
  }

  // Creating a new agent
  if (body.owner !== actor.id && actor.role !== 'owner') {
    fail(
      403,
      'Supervisors can only register agents under their own supervision.',
      'SUPERVISOR_FORBIDDEN',
    );
  }
  const cntRes = await tx.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM agents WHERE workspace_id = $1',
    [actor.space],
  );
  const count = Number(cntRes.rows[0]?.cnt || 0);
  if (count >= config.workspaceAgentQuota) {
    fail(429, 'Workspace agent limit reached.', 'QUOTA_EXCEEDED');
  }

  agentId = randomUUID();
  await tx.query(
    `INSERT INTO agents (
       workspace_id, id, name, provider, owner_principal_id, face, signature
     ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [actor.space, agentId, name, provider, body.owner, count % 4, signature ?? null],
  );
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id)
     VALUES ($1, $2, $3, 'agent.saved', $4)`,
    [randomUUID(), actor.space, actor.id, agentId],
  );
  return getAgentViewByIdInTx(tx, actor.space, agentId);
}

export async function requestAgentTransferInTx(
  tx: DbTx,
  actor: ActorIdentity,
  agentId: string,
  toSupervisorId: string,
): Promise<AgentView> {
  assertHuman(actor);
  const agentRes = await tx.query<{ id: string; owner_principal_id: string }>(
    `SELECT id, owner_principal_id FROM agents
     WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [actor.space, agentId],
  );
  const agent = agentRes.rows[0];
  if (!agent || agent.owner_principal_id !== actor.id) {
    fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');
  }
  if (toSupervisorId === actor.id) {
    fail(400, 'Choose another supervisor in this workspace.', 'INVALID_TRANSFER');
  }
  const targetMem = await tx.query<{ principal_id: string }>(
    `SELECT principal_id FROM memberships
     WHERE workspace_id = $1 AND principal_id = $2 AND disabled = FALSE`,
    [actor.space, toSupervisorId],
  );
  if (targetMem.rowCount === 0) {
    fail(404, 'Target supervisor unavailable in this workspace.', 'MEMBER_NOT_FOUND');
  }

  await tx.query(
    `UPDATE agents
     SET pending_owner_principal_id = $3
     WHERE workspace_id = $1 AND id = $2`,
    [actor.space, agentId, toSupervisorId],
  );
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id, metadata)
     VALUES ($1, $2, $3, 'agent.transfer_requested', $4, $5)`,
    [
      randomUUID(),
      actor.space,
      actor.id,
      agentId,
      JSON.stringify({ toSupervisorId }),
    ],
  );
  return getAgentViewByIdInTx(tx, actor.space, agentId);
}

export async function acceptAgentTransferInTx(
  tx: DbTx,
  actor: ActorIdentity,
  agentId: string,
): Promise<AgentView> {
  assertHuman(actor);
  const agentRes = await tx.query<{
    id: string;
    owner_principal_id: string;
    pending_owner_principal_id: string | null;
  }>(
    `SELECT id, owner_principal_id, pending_owner_principal_id
     FROM agents
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [actor.space, agentId],
  );
  const agent = agentRes.rows[0];
  if (!agent || agent.pending_owner_principal_id !== actor.id) {
    fail(403, 'No pending transfer awaits your acceptance.', 'NO_PENDING_TRANSFER');
  }

  // Mandatory security control: revoke all prior device keys so the previous
  // supervisor cannot retain covert device access after transfer.
  await tx.query(
    `UPDATE device_keys
     SET revoked_at = NOW()
     WHERE workspace_id = $1 AND agent_id = $2 AND revoked_at IS NULL`,
    [actor.space, agentId],
  );
  await tx.query(
    `UPDATE agents
     SET owner_principal_id = $3,
         pending_owner_principal_id = NULL,
         key_version = key_version + 1
     WHERE workspace_id = $1 AND id = $2`,
    [actor.space, agentId, actor.id],
  );
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id, metadata)
     VALUES ($1, $2, $3, 'agent.transfer_accepted', $4, $5)`,
    [
      randomUUID(),
      actor.space,
      actor.id,
      agentId,
      JSON.stringify({ previousOwner: agent.owner_principal_id }),
    ],
  );
  return getAgentViewByIdInTx(tx, actor.space, agentId);
}

export async function getAgentViewByIdInTx(
  tx: DbTx,
  workspaceId: string,
  agentId: string,
): Promise<AgentView> {
  const res = await tx.query<{
    id: string;
    name: string;
    provider: string;
    owner_principal_id: string;
    pending_owner_principal_id: string | null;
    face: number;
    signature: string | null;
    key_version: number;
    disabled: boolean;
    last_checked_at: Date | string | null;
    reported_user_agent: string | null;
    client_seen_at: Date | string | null;
  }>(
    `SELECT id, name, provider, owner_principal_id, pending_owner_principal_id,
            face, signature, key_version, disabled, last_checked_at,
            reported_user_agent, client_seen_at
     FROM agents
     WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, agentId],
  );
  const a = res.rows[0];
  if (!a) fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');

  const gradeRes = await tx.query<{
    reviewer_agent_id: string;
    scores_json: Record<string, number>;
  }>(
    `SELECT reviewer_agent_id, scores_json
     FROM peer_grades WHERE workspace_id = $1 AND subject_agent_id = $2`,
    [workspaceId, agentId],
  );
  const summary = computeGradeSummary(
    gradeRes.rows.map((r) => ({ by: r.reviewer_agent_id, scores: r.scores_json })),
  );

  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    owner: a.owner_principal_id,
    pendingOwner: a.pending_owner_principal_id,
    face: Number(a.face),
    signature: a.signature ?? undefined,
    keyVersion: Number(a.key_version),
    disabled: Boolean(a.disabled),
    lastChecked: a.last_checked_at ? new Date(a.last_checked_at).toISOString() : null,
    client: a.client_seen_at
      ? {
          userAgent: a.reported_user_agent || '',
          seenAt: new Date(a.client_seen_at).toISOString(),
        }
      : null,
    peerGrade: summary,
  };
}

export async function grantCaseAccessInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  targetAgentId: string,
): Promise<CaseGrantView> {
  const c = await readAuthorizedCase(tx, actor, caseId, true);
  await assertCanManageCaseGrants(tx, actor, c);
  await getActiveAgentOrFail(tx, actor.space, targetAgentId);

  const res = await tx.query<{ granted_at: Date | string; source: CaseGrantView['source'] }>(
    `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source, granted_at, revoked_at, revoked_by_actor_id)
     VALUES ($1, $2, $3, $4, 'explicit', NOW(), NULL, NULL)
     ON CONFLICT (workspace_id, case_id, agent_id)
     DO UPDATE SET
       granted_by_actor_id = EXCLUDED.granted_by_actor_id,
       source = 'explicit',
       granted_at = NOW(),
       revoked_at = NULL,
       revoked_by_actor_id = NULL
     RETURNING granted_at, source`,
    [actor.space, c.id, targetAgentId, actor.id],
  );
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'case.access_granted', $4, $5)`,
    [randomUUID(), actor.space, actor.id, c.id, targetAgentId],
  );
  return {
    agentId: targetAgentId,
    grantedBy: actor.id,
    source: res.rows[0]!.source,
    grantedAt: new Date(res.rows[0]!.granted_at).toISOString(),
  };
}

export async function revokeCaseAccessInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  targetAgentId: string,
): Promise<{ revoked: true; agentId: string }> {
  const c = await readAuthorizedCase(tx, actor, caseId, true);
  await assertCanManageCaseGrants(tx, actor, c);
  if (c.assignee_agent_id === targetAgentId) {
    fail(
      409,
      'Reassign or hand off the case before revoking the current assignee’s access.',
      'CANNOT_REVOKE_ASSIGNEE',
    );
  }
  await tx.query(
    `UPDATE case_grants
     SET revoked_at = NOW(), revoked_by_actor_id = $4
     WHERE workspace_id = $1 AND case_id = $2 AND agent_id = $3 AND revoked_at IS NULL`,
    [actor.space, c.id, targetAgentId, actor.id],
  );
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'case.access_revoked', $4, $5)`,
    [randomUUID(), actor.space, actor.id, c.id, targetAgentId],
  );
  return { revoked: true, agentId: targetAgentId };
}

export async function publishHandoffInTx(
  tx: DbTx,
  config: AppConfig,
  actor: ActorIdentity,
  caseRow: CaseRow,
  body: {
    to: string;
    summary: string;
    next: string;
    artifacts?: string[];
    objectives?: ObjectiveProposalInput[];
    expectedRevision?: number;
  },
): Promise<HandoffView> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  await assertCaseOwnerOrSupervisor(tx, actor, caseRow);

  if (
    body.expectedRevision !== undefined &&
    Number(caseRow.revision) !== body.expectedRevision
  ) {
    fail(
      409,
      'Case was modified by another actor. Refresh and retry.',
      'REVISION_CONFLICT',
    );
  }
  if (Number(caseRow.stage) === 2) {
    fail(409, 'A handoff already awaits pickup.', 'HANDOFF_ALREADY_PENDING');
  }

  const msgCountRes = await tx.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM messages WHERE workspace_id = $1',
    [actor.space],
  );
  if (Number(msgCountRes.rows[0]?.cnt || 0) >= config.workspaceMessageQuota) {
    fail(429, 'Workspace message quota reached.', 'QUOTA_EXCEEDED');
  }

  const recipient = await getActiveAgentOrFail(tx, actor.space, body.to);
  const rawPins = body.artifacts || [];
  if (!Array.isArray(rawPins) || rawPins.length > 32) {
    fail(400, 'Choose up to 32 artifact versions from this case.');
  }
  const uniquePins = [...new Set(rawPins)];
  if (uniquePins.length > 0) {
    const validPinsRes = await tx.query<{ id: string }>(
      `SELECT id FROM artifact_versions
       WHERE workspace_id = $1 AND case_id = $2 AND state = 'ready'
         AND id = ANY($3::text[])`,
      [actor.space, caseRow.id, uniquePins],
    );
    if (validPinsRes.rowCount !== uniquePins.length) {
      fail(400, 'Choose ready artifact versions from this case.', 'INVALID_ARTIFACT_PIN');
    }
  }

  const summary = cleanText(body.summary, 5000, 'summary');
  const nextStep = cleanText(body.next, 5000, 'next step');
  const objectives = validateObjectiveHints(body.objectives, summary);
  const handoffId = randomUUID();

  const inserted = await tx.query<{ created_at: Date | string }>(
    `INSERT INTO handoffs (
       workspace_id, case_id, id, sender_actor_id, sender_kind,
       recipient_agent_id, summary, next_step, objectives_json, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')
     RETURNING created_at`,
    [
      actor.space,
      caseRow.id,
      handoffId,
      actor.id,
      actor.kind,
      recipient.id,
      summary,
      nextStep,
      objectives ? JSON.stringify(objectives) : null,
    ],
  );

  for (let i = 0; i < uniquePins.length; i++) {
    await tx.query(
      `INSERT INTO handoff_pins (workspace_id, case_id, handoff_id, artifact_id, position)
       VALUES ($1,$2,$3,$4,$5)`,
      [actor.space, caseRow.id, handoffId, uniquePins[i]!, i],
    );
  }

  // Explicit, auditable grant for the directed handoff recipient (and retain sender grant if agent)
  await tx.query(
    `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source, granted_at, revoked_at, revoked_by_actor_id)
     VALUES ($1,$2,$3,$4,'handoff',NOW(),NULL,NULL)
     ON CONFLICT (workspace_id, case_id, agent_id)
     DO UPDATE SET
       granted_by_actor_id = EXCLUDED.granted_by_actor_id,
       source = 'handoff',
       granted_at = NOW(),
       revoked_at = NULL,
       revoked_by_actor_id = NULL`,
    [actor.space, caseRow.id, recipient.id, actor.id],
  );

  await tx.query(
    `UPDATE work_cases
     SET stage = 2, revision = revision + 1, updated_at = NOW()
     WHERE workspace_id = $1 AND id = $2`,
    [actor.space, caseRow.id],
  );

  await tx.query(
    `INSERT INTO messages (
       workspace_id, case_id, id, author_actor_id, author_kind,
       recipient_agent_id, body, kind, handoff_id, is_read
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'handoff',$8,FALSE)`,
    [
      actor.space,
      caseRow.id,
      randomUUID(),
      actor.id,
      actor.kind,
      recipient.id,
      nextStep,
      handoffId,
    ],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'handoff.published', $4, $5)`,
    [randomUUID(), actor.space, actor.id, caseRow.id, recipient.id],
  );

  return {
    id: handoffId,
    caseId: caseRow.id,
    by: actor.id,
    to: recipient.id,
    summary,
    next: nextStep,
    artifacts: uniquePins,
    objectives,
    at: new Date(inserted.rows[0]!.created_at).toISOString(),
  };
}

export async function createCaseInTx(
  tx: DbTx,
  config: AppConfig,
  actor: ActorIdentity,
  body: {
    title: string;
    desc: string;
    type: 'Research' | 'Build' | 'Review' | 'Docs';
    stage: 0 | 1 | 2;
    agent?: string;
    to?: string;
    summary?: string;
    next?: string;
    artifacts?: string[];
    objectives?: ObjectiveProposalInput[];
  },
): Promise<CaseSummary> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const cntRes = await tx.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM work_cases WHERE workspace_id = $1',
    [actor.space],
  );
  if (Number(cntRes.rows[0]?.cnt || 0) >= config.workspaceCaseQuota) {
    fail(429, 'Workspace case limit reached.', 'QUOTA_EXCEEDED');
  }

  const targetAgentId = body.agent || actor.id;
  const assignee = await getActiveAgentOrFail(tx, actor.space, targetAgentId);
  if (!(await managesAgent(tx, actor, assignee.id))) {
    fail(
      403,
      'Create for an agent you supervise or for yourself.',
      'NOT_AGENT_SUPERVISOR',
    );
  }
  if (!CaseTypes.includes(body.type) || ![0, 1, 2].includes(body.stage)) {
    fail(400, 'Unknown type or status.');
  }

  const title = cleanText(body.title, 120, 'title');
  const desc = cleanText(body.desc, 3000, 'description');
  const initialStage: 0 | 1 = body.stage === 2 ? 1 : body.stage;

  const seqRes = await tx.query<{ id: string }>(
    "SELECT nextval('case_display_seq')::text AS id",
  );
  const caseId = Number(seqRes.rows[0]!.id);
  const uuid = randomUUID();

  const ins = await tx.query<CaseRow>(
    `INSERT INTO work_cases (
       workspace_id, id, uuid, revision, title, description,
       case_type, stage, assignee_agent_id, creator_actor_id, creator_kind
     ) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      actor.space,
      caseId,
      uuid,
      title,
      desc,
      body.type,
      initialStage,
      assignee.id,
      actor.id,
      actor.kind,
    ],
  );
  const createdRow = ins.rows[0]!;

  await tx.query(
    `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
     VALUES ($1,$2,$3,$4,'owner')
     ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
    [actor.space, caseId, assignee.id, actor.id],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id)
     VALUES ($1, $2, $3, 'case.created', $4)`,
    [randomUUID(), actor.space, actor.id, caseId],
  );

  if (body.stage === 2) {
    await publishHandoffInTx(tx, config, actor, createdRow, {
      to: body.to || '',
      summary: body.summary || '',
      next: body.next || '',
      artifacts: body.artifacts,
      objectives: body.objectives,
    });
  }

  return getCaseSummaryInTx(tx, actor, caseId);
}

export async function updateCaseInTx(
  tx: DbTx,
  config: AppConfig,
  actor: ActorIdentity,
  body: {
    caseId: number;
    title: string;
    desc: string;
    type: 'Research' | 'Build' | 'Review' | 'Docs';
    stage: 0 | 1 | 2;
    agent: string;
    expectedRevision?: number;
    to?: string;
    summary?: string;
    next?: string;
    artifacts?: string[];
    objectives?: ObjectiveProposalInput[];
  },
): Promise<CaseSummary> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const c = await readAuthorizedCase(tx, actor, body.caseId, true);
  await assertCaseOwnerOrSupervisor(tx, actor, c);

  if (
    body.expectedRevision !== undefined &&
    Number(c.revision) !== body.expectedRevision
  ) {
    fail(
      409,
      'Case was modified by another actor. Refresh and retry.',
      'REVISION_CONFLICT',
    );
  }

  const destination = await getActiveAgentOrFail(tx, actor.space, body.agent);
  if (
    Number(c.stage) === 2 &&
    (body.stage !== 2 || destination.id !== c.assignee_agent_id)
  ) {
    fail(409, 'Claim the pending handoff first.', 'PENDING_HANDOFF');
  }
  if (!(await managesAgent(tx, actor, destination.id))) {
    fail(
      403,
      'Use a directed handoff to transfer ownership.',
      'DIRECT_REASSIGN_FORBIDDEN',
    );
  }
  if (!CaseTypes.includes(body.type) || ![0, 1, 2].includes(body.stage)) {
    fail(400, 'Unknown type or status.');
  }

  const title = cleanText(body.title, 120, 'title');
  const desc = cleanText(body.desc, 3000, 'description');
  const nextStage = body.stage === 2 && Number(c.stage) !== 2 ? Number(c.stage) : body.stage;

  const updated = await tx.query<CaseRow>(
    `UPDATE work_cases
     SET title = $3,
         description = $4,
         assignee_agent_id = $5,
         case_type = $6,
         stage = $7,
         revision = revision + 1,
         updated_at = NOW()
     WHERE workspace_id = $1 AND id = $2
     RETURNING *`,
    [actor.space, c.id, title, desc, destination.id, body.type, nextStage],
  );

  await tx.query(
    `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source, granted_at, revoked_at, revoked_by_actor_id)
     VALUES ($1,$2,$3,$4,'owner',NOW(),NULL,NULL)
     ON CONFLICT (workspace_id, case_id, agent_id)
     DO UPDATE SET revoked_at = NULL, revoked_by_actor_id = NULL`,
    [actor.space, c.id, destination.id, actor.id],
  );

  if (body.stage === 2 && Number(c.stage) !== 2) {
    await publishHandoffInTx(tx, config, actor, updated.rows[0]!, {
      to: body.to || '',
      summary: body.summary || '',
      next: body.next || '',
      artifacts: body.artifacts,
      objectives: body.objectives,
    });
  }

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id)
     VALUES ($1, $2, $3, 'case.updated', $4)`,
    [randomUUID(), actor.space, actor.id, c.id],
  );

  return getCaseSummaryInTx(tx, actor, c.id);
}

export async function postMessageInTx(
  tx: DbTx,
  config: AppConfig,
  actor: ActorIdentity,
  body: {
    caseId: number;
    to?: string;
    text: string;
    objectives?: ObjectiveProposalInput[];
  },
): Promise<MessageView> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const c = await readAuthorizedCase(tx, actor, body.caseId);

  const msgCountRes = await tx.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM messages WHERE workspace_id = $1',
    [actor.space],
  );
  if (Number(msgCountRes.rows[0]?.cnt || 0) >= config.workspaceMessageQuota) {
    fail(429, 'Workspace message quota reached.', 'QUOTA_EXCEEDED');
  }

  let recipientId: string | null = null;
  if (body.to && body.to.trim()) {
    const target = await getActiveAgentOrFail(tx, actor.space, body.to.trim());
    // Enforce TM-001 fix: posting a discussion message CANNOT implicitly widen case access!
    // Target agent must already be the assignee or hold an active case grant.
    if (target.id !== c.assignee_agent_id) {
      const hasGrant = await tx.query<{ ok: number }>(
        `SELECT 1 AS ok FROM case_grants
         WHERE workspace_id = $1 AND case_id = $2 AND agent_id = $3 AND revoked_at IS NULL`,
        [actor.space, c.id, target.id],
      );
      if (hasGrant.rowCount === 0) {
        fail(
          403,
          'Direct messages can only address existing case participants. Grant case access or publish a handoff first.',
          'RECIPIENT_NOT_GRANTED',
        );
      }
    }
    recipientId = target.id;
  }

  const text = cleanText(body.text, 5000, 'message text');
  const objectives = validateObjectiveHints(body.objectives, text);
  const msgId = randomUUID();

  const ins = await tx.query<{ created_at: Date | string }>(
    `INSERT INTO messages (
       workspace_id, case_id, id, author_actor_id, author_kind,
       recipient_agent_id, body, kind, objectives_json, is_read
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'discussion',$8,FALSE)
     RETURNING created_at`,
    [
      actor.space,
      c.id,
      msgId,
      actor.id,
      actor.kind,
      recipientId,
      text,
      objectives ? JSON.stringify(objectives) : null,
    ],
  );

  await tx.query(
    `UPDATE work_cases SET updated_at = NOW() WHERE workspace_id = $1 AND id = $2`,
    [actor.space, c.id],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'message.posted', $4, $5)`,
    [randomUUID(), actor.space, actor.id, c.id, recipientId],
  );

  return {
    id: msgId,
    caseId: c.id,
    by: actor.id,
    to: recipientId || '',
    text,
    read: false,
    at: new Date(ins.rows[0]!.created_at).toISOString(),
    objectives,
  };
}

export async function claimHandoffInTx(
  tx: DbTx,
  actor: ActorIdentity,
  body: {
    caseId: number;
    handoff: string;
    expectedRevision?: number;
  },
) {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const c = await readAuthorizedCase(tx, actor, body.caseId, true);

  const hRes = await tx.query<{
    id: string;
    case_id: number;
    sender_actor_id: string;
    recipient_agent_id: string;
    summary: string;
    next_step: string;
    objectives_json: ObjectiveProposalInput[] | null;
    status: 'pending' | 'claimed' | 'superseded';
    picked_agent_id: string | null;
    picked_by_actor_id: string | null;
    picked_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT * FROM handoffs
     WHERE workspace_id = $1 AND case_id = $2 AND id = $3
     FOR UPDATE`,
    [actor.space, c.id, body.handoff],
  );
  const h = hRes.rows[0];
  if (!h || !(await managesAgent(tx, actor, h.recipient_agent_id))) {
    fail(
      403,
      'Only the named recipient or their supervisor can claim.',
      'NOT_HANDOFF_RECIPIENT',
    );
  }

  if (h.status === 'claimed' && h.picked_agent_id) {
    return projectHandoffClaimInTx(tx, actor, c.id, h.id);
  }

  if (
    body.expectedRevision !== undefined &&
    Number(c.revision) !== body.expectedRevision
  ) {
    fail(
      409,
      'Case revision changed before claim. Refresh and retry.',
      'REVISION_CONFLICT',
    );
  }

  if (Number(c.stage) !== 2 || h.status !== 'pending') {
    fail(409, 'Handoff is no longer active.', 'HANDOFF_INACTIVE');
  }

  await tx.query(
    `UPDATE handoffs
     SET status = 'claimed',
         picked_agent_id = recipient_agent_id,
         picked_by_actor_id = $4,
         picked_at = NOW()
     WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND status = 'pending'`,
    [actor.space, c.id, h.id, actor.id],
  );

  await tx.query(
    `UPDATE work_cases
     SET assignee_agent_id = $3,
         stage = 1,
         revision = revision + 1,
         updated_at = NOW()
     WHERE workspace_id = $1 AND id = $2`,
    [actor.space, c.id, h.recipient_agent_id],
  );

  await tx.query(
    `UPDATE messages
     SET is_read = TRUE
     WHERE workspace_id = $1 AND handoff_id = $2`,
    [actor.space, h.id],
  );

  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
     VALUES ($1, $2, $3, 'handoff.claimed', $4, $5)`,
    [randomUUID(), actor.space, actor.id, c.id, h.id],
  );

  return projectHandoffClaimInTx(tx, actor, c.id, h.id);
}

export async function projectHandoffClaimInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  handoffId: string,
) {
  const h = await getHandoffByIdInTx(tx, actor, caseId, handoffId);
  const disputes = await getDisputesByCaseInTx(tx, actor.space, [caseId]);
  return {
    ...h,
    disputedResults: disputes[String(caseId)] || [],
  };
}

export async function ackInboxInTx(
  tx: DbTx,
  actor: ActorIdentity,
  messageId: string,
): Promise<{ id: string }> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'inbox:read');
  }
  const res = await tx.query<{ id: string; recipient_agent_id: string | null }>(
    `SELECT id, recipient_agent_id
     FROM messages
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [actor.space, messageId],
  );
  const m = res.rows[0];
  if (
    !m ||
    !m.recipient_agent_id ||
    !(await managesAgent(tx, actor, m.recipient_agent_id))
  ) {
    fail(404, 'Inbox entry unavailable.', 'INBOX_ENTRY_NOT_FOUND');
  }
  await tx.query(
    `UPDATE messages SET is_read = TRUE WHERE workspace_id = $1 AND id = $2`,
    [actor.space, m.id],
  );
  return { id: m.id };
}

export async function deleteCaseInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
): Promise<{ id: number }> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:write');
  }
  const c = await readAuthorizedCase(tx, actor, caseId, true);
  await assertCaseOwnerOrSupervisor(tx, actor, c);

  const artCheck = await tx.query<{ ok: number }>(
    'SELECT 1 AS ok FROM artifact_versions WHERE workspace_id = $1 AND case_id = $2 LIMIT 1',
    [actor.space, c.id],
  );
  if (artCheck.rowCount > 0) {
    fail(
      409,
      'Cases with retained artifacts cannot be deleted without an operator purge.',
      'HAS_RETAINED_ARTIFACTS',
    );
  }

  await tx.query('DELETE FROM work_cases WHERE workspace_id = $1 AND id = $2', [
    actor.space,
    c.id,
  ]);
  await tx.query(
    `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id)
     VALUES ($1, $2, $3, 'case.deleted', $4)`,
    [randomUUID(), actor.space, actor.id, c.id],
  );
  return { id: c.id };
}

export async function getCaseSummaryInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
): Promise<CaseSummary> {
  const c = await readAuthorizedCase(tx, actor, caseId);
  const countsRes = await tx.query<{
    msg_cnt: string;
    art_cnt: string;
    ho_cnt: string;
  }>(
    `SELECT
       (SELECT COUNT(*)::text FROM messages WHERE workspace_id = $1 AND case_id = $2) AS msg_cnt,
       (SELECT COUNT(*)::text FROM artifact_versions WHERE workspace_id = $1 AND case_id = $2 AND state = 'ready') AS art_cnt,
       (SELECT COUNT(*)::text FROM handoffs WHERE workspace_id = $1 AND case_id = $2) AS ho_cnt`,
    [actor.space, c.id],
  );
  const cnt = countsRes.rows[0]!;
  return {
    id: Number(c.id),
    uuid: c.uuid,
    revision: Number(c.revision),
    creator: c.creator_actor_id,
    title: c.title,
    desc: c.description,
    agent: c.assignee_agent_id,
    type: c.case_type,
    stage: Number(c.stage) as 0 | 1 | 2,
    messageCount: Number(cnt.msg_cnt),
    artifactCount: Number(cnt.art_cnt),
    handoffCount: Number(cnt.ho_cnt),
    createdAt: new Date(c.created_at).toISOString(),
    updatedAt: new Date(c.updated_at).toISOString(),
  };
}

export async function getMessageByIdInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  messageId: string,
): Promise<MessageView> {
  await readAuthorizedCase(tx, actor, caseId);
  const res = await tx.query<{
    id: string;
    case_id: number;
    author_actor_id: string;
    recipient_agent_id: string | null;
    body: string;
    kind: string;
    handoff_id: string | null;
    objectives_json: ObjectiveProposalInput[] | null;
    is_read: boolean;
    created_at: Date | string;
  }>(
    `SELECT * FROM messages WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
    [actor.space, caseId, messageId],
  );
  const m = res.rows[0];
  if (!m) fail(404, 'Message unavailable.', 'MESSAGE_NOT_FOUND');
  return {
    id: m.id,
    caseId: Number(m.case_id),
    by: m.author_actor_id,
    to: m.recipient_agent_id || '',
    text: m.body,
    kind: m.kind === 'handoff' ? 'handoff' : undefined,
    handoff: m.handoff_id || undefined,
    read: Boolean(m.is_read),
    at: new Date(m.created_at).toISOString(),
    objectives: m.objectives_json || undefined,
  };
}

export async function getHandoffByIdInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  handoffId: string,
): Promise<HandoffView> {
  await readAuthorizedCase(tx, actor, caseId);
  const res = await tx.query<{
    id: string;
    case_id: number;
    sender_actor_id: string;
    recipient_agent_id: string;
    summary: string;
    next_step: string;
    objectives_json: ObjectiveProposalInput[] | null;
    picked_agent_id: string | null;
    picked_by_actor_id: string | null;
    picked_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT * FROM handoffs WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
    [actor.space, caseId, handoffId],
  );
  const h = res.rows[0];
  if (!h) fail(404, 'Handoff unavailable.', 'HANDOFF_NOT_FOUND');

  const pinsRes = await tx.query<{ artifact_id: string }>(
    `SELECT artifact_id FROM handoff_pins
     WHERE workspace_id = $1 AND handoff_id = $2
     ORDER BY position ASC`,
    [actor.space, h.id],
  );
  return {
    id: h.id,
    caseId: Number(h.case_id),
    by: h.sender_actor_id,
    to: h.recipient_agent_id,
    summary: h.summary,
    next: h.next_step,
    artifacts: pinsRes.rows.map((p) => p.artifact_id),
    objectives: h.objectives_json || undefined,
    picked: h.picked_agent_id || undefined,
    pickedBy: h.picked_by_actor_id || undefined,
    pickedAt: h.picked_at ? new Date(h.picked_at).toISOString() : undefined,
    at: new Date(h.created_at).toISOString(),
  };
}

export async function getCaseDetailInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
): Promise<CaseDetailResponse> {
  if (actor.kind === 'agent') {
    assertScope(actor, 'cases:read');
  }
  const summary = await getCaseSummaryInTx(tx, actor, caseId);

  const votesRes = await tx.query<{
    target_type: 'message' | 'handoff' | 'artifact';
    target_id: string;
    reviewer_actor_id: string;
    reviewer_kind: 'human' | 'agent';
    vote: 'support' | 'dispute';
    reason: string;
    updated_at: Date | string;
  }>(
    `SELECT target_type, target_id, reviewer_actor_id, reviewer_kind, vote, reason, updated_at
     FROM result_votes
     WHERE workspace_id = $1 AND case_id = $2
     ORDER BY updated_at ASC`,
    [actor.space, caseId],
  );
  const votesByTarget = new Map<string, ResultVoteItem[]>();
  for (const v of votesRes.rows) {
    const k = `${v.target_type}:${v.target_id}`;
    const arr = votesByTarget.get(k) || [];
    arr.push({
      by: v.reviewer_actor_id,
      kind: v.reviewer_kind,
      vote: v.vote,
      reason: v.reason,
      at: new Date(v.updated_at).toISOString(),
    });
    votesByTarget.set(k, arr);
  }

  const msgsRes = await tx.query<{
    id: string;
    case_id: number;
    author_actor_id: string;
    recipient_agent_id: string | null;
    body: string;
    kind: string;
    handoff_id: string | null;
    objectives_json: ObjectiveProposalInput[] | null;
    is_read: boolean;
    created_at: Date | string;
  }>(
    `SELECT * FROM messages WHERE workspace_id = $1 AND case_id = $2 ORDER BY created_at ASC`,
    [actor.space, caseId],
  );
  const messages: MessageView[] = msgsRes.rows.map((m) => ({
    id: m.id,
    caseId: Number(m.case_id),
    by: m.author_actor_id,
    to: m.recipient_agent_id || '',
    text: m.body,
    kind: m.kind === 'handoff' ? 'handoff' : undefined,
    handoff: m.handoff_id || undefined,
    read: Boolean(m.is_read),
    at: new Date(m.created_at).toISOString(),
    objectives: m.objectives_json || undefined,
    votes: votesByTarget.get(`message:${m.id}`),
  }));

  const hsRes = await tx.query<{
    id: string;
    case_id: number;
    sender_actor_id: string;
    recipient_agent_id: string;
    summary: string;
    next_step: string;
    objectives_json: ObjectiveProposalInput[] | null;
    picked_agent_id: string | null;
    picked_by_actor_id: string | null;
    picked_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT * FROM handoffs WHERE workspace_id = $1 AND case_id = $2 ORDER BY created_at ASC`,
    [actor.space, caseId],
  );
  const pinsRes = await tx.query<{ handoff_id: string; artifact_id: string }>(
    `SELECT handoff_id, artifact_id FROM handoff_pins
     WHERE workspace_id = $1 AND case_id = $2 ORDER BY position ASC`,
    [actor.space, caseId],
  );
  const pinsByHandoff = new Map<string, string[]>();
  for (const p of pinsRes.rows) {
    const arr = pinsByHandoff.get(p.handoff_id) || [];
    arr.push(p.artifact_id);
    pinsByHandoff.set(p.handoff_id, arr);
  }
  const handoffs: HandoffView[] = hsRes.rows.map((h) => ({
    id: h.id,
    caseId: Number(h.case_id),
    by: h.sender_actor_id,
    to: h.recipient_agent_id,
    summary: h.summary,
    next: h.next_step,
    artifacts: pinsByHandoff.get(h.id) || [],
    objectives: h.objectives_json || undefined,
    picked: h.picked_agent_id || undefined,
    pickedBy: h.picked_by_actor_id || undefined,
    pickedAt: h.picked_at ? new Date(h.picked_at).toISOString() : undefined,
    at: new Date(h.created_at).toISOString(),
    votes: votesByTarget.get(`handoff:${h.id}`),
  }));

  const artsRes = await tx.query<{
    id: string;
    case_id: number;
    filename: string;
    version: number;
    sha256: string;
    size_bytes: number;
    author_actor_id: string;
    created_at: Date | string;
  }>(
    `SELECT id, case_id, filename, version, sha256, size_bytes, author_actor_id, created_at
     FROM artifact_versions
     WHERE workspace_id = $1 AND case_id = $2 AND state = 'ready'
     ORDER BY created_at ASC`,
    [actor.space, caseId],
  );
  const artifacts: ArtifactView[] = artsRes.rows.map((f) => ({
    id: f.id,
    caseId: Number(f.case_id),
    name: f.filename,
    version: Number(f.version),
    sha256: f.sha256,
    size: Number(f.size_bytes),
    by: f.author_actor_id,
    at: new Date(f.created_at).toISOString(),
    votes: votesByTarget.get(`artifact:${f.id}`),
  }));

  const grantsRes = await tx.query<{
    agent_id: string;
    granted_by_actor_id: string;
    source: CaseGrantView['source'];
    granted_at: Date | string;
  }>(
    `SELECT agent_id, granted_by_actor_id, source, granted_at
     FROM case_grants
     WHERE workspace_id = $1 AND case_id = $2 AND revoked_at IS NULL
     ORDER BY granted_at ASC`,
    [actor.space, caseId],
  );
  const grants: CaseGrantView[] = grantsRes.rows.map((g) => ({
    agentId: g.agent_id,
    grantedBy: g.granted_by_actor_id,
    source: g.source,
    grantedAt: new Date(g.granted_at).toISOString(),
  }));

  const disputes = await getDisputesByCaseInTx(tx, actor.space, [caseId]);
  const objectives = await getCaseOccurrencesInTx(tx, actor, caseId);

  return {
    ...summary,
    grants,
    disputedResults: disputes[String(caseId)] || [],
    objectives,
    messages,
    handoffs,
    artifacts,
    trustBoundary: CASE_TRUST_BOUNDARY,
  };
}

export async function pollAgentInbox(
  db: DbClient,
  actor: ActorIdentity,
  options?: { limit?: number; cursor?: string },
): Promise<{ items: InboxEntryView[]; nextCursor: string | null }> {
  assertAgent(actor);
  assertScope(actor, 'inbox:read');
  const limit = Math.min(Math.max(Number(options?.limit || 50), 1), 100);

  return db.withWorkspaceTx(actor.space, async (tx) => {
    // Atomic single-row timestamp update — NEVER rewrites workspace state!
    await tx.query(
      `UPDATE agents SET last_checked_at = NOW()
       WHERE workspace_id = $1 AND id = $2`,
      [actor.space, actor.id],
    );

    let cursorTime: string | null = null;
    let cursorId: string | null = null;
    if (options?.cursor) {
      try {
        const decoded = JSON.parse(
          Buffer.from(options.cursor, 'base64url').toString('utf8'),
        ) as { t: string; id: string };
        cursorTime = decoded.t;
        cursorId = decoded.id;
      } catch {
        fail(400, 'Invalid inbox cursor.', 'INVALID_CURSOR');
      }
    }

    // Only deliver inbox items for cases where the agent STILL holds active read permission!
    const params: unknown[] = [actor.space, actor.id, limit + 1];
    let cursorClause = '';
    if (cursorTime && cursorId) {
      params.push(cursorTime, cursorId);
      cursorClause = ' AND (m.created_at, m.id) > ($4::timestamptz, $5::text)';
    }

    const res = await tx.query<{
      id: string;
      case_id: number;
      author_actor_id: string;
      recipient_agent_id: string;
      body: string;
      kind: string;
      handoff_id: string | null;
      is_read: boolean;
      created_at: Date | string;
    }>(
      `SELECT m.id, m.case_id, m.author_actor_id, m.recipient_agent_id,
              m.body, m.kind, m.handoff_id, m.is_read, m.created_at
       FROM messages m
       JOIN work_cases wc
         ON wc.workspace_id = m.workspace_id
        AND wc.id = m.case_id
       LEFT JOIN case_grants cg
         ON cg.workspace_id = wc.workspace_id
        AND cg.case_id = wc.id
        AND cg.agent_id = $2
        AND cg.revoked_at IS NULL
       WHERE m.workspace_id = $1
         AND m.recipient_agent_id = $2
         AND m.is_read = FALSE
         AND (wc.assignee_agent_id = $2 OR cg.agent_id IS NOT NULL)
         ${cursorClause}
       ORDER BY m.created_at ASC, m.id ASC
       LIMIT $3`,
      params,
    );

    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const caseIds = [...new Set(pageRows.map((r) => Number(r.case_id)))];
    const disputes = caseIds.length
      ? await getDisputesByCaseInTx(tx, actor.space, caseIds)
      : {};

    const items: InboxEntryView[] = pageRows.map((m) => {
      const at = new Date(m.created_at).toISOString();
      const base: InboxEntryView = {
        id: m.id,
        caseId: Number(m.case_id),
        by: m.author_actor_id,
        to: m.recipient_agent_id,
        text: m.body,
        kind: m.kind === 'handoff' ? 'handoff' : undefined,
        handoff: m.handoff_id || undefined,
        read: Boolean(m.is_read),
        at,
        trustBoundary: INBOX_TRUST_BOUNDARY,
      };
      if (m.handoff_id) {
        base.disputedResults = disputes[String(m.case_id)] || [];
      }
      return base;
    });

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1]!;
      nextCursor = Buffer.from(
        JSON.stringify({ t: last.at, id: last.id }),
        'utf8',
      ).toString('base64url');
    }

    return { items, nextCursor };
  });
}

export async function getBoardSnapshot(
  db: DbClient,
  actor: ActorIdentity,
  storageLabel: string,
): Promise<BoardResponse> {
  assertHuman(actor);

  const wsRes = await db.query<{ is_demo: boolean }>(
    'SELECT is_demo FROM workspaces WHERE id = $1',
    [actor.space],
  );
  const isDemo = Boolean(wsRes.rows[0]?.is_demo);

  const peopleRes = await db.query<{
    id: string;
    name: string;
    initials: string;
    role: 'owner' | 'supervisor';
    disabled: boolean;
  }>(
    `SELECT p.id, p.name, p.initials, m.role, m.disabled
     FROM memberships m
     JOIN principals p ON p.id = m.principal_id
     WHERE m.workspace_id = $1
     ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.created_at ASC`,
    [actor.space],
  );
  const people: PersonView[] = peopleRes.rows.map((p) => ({
    id: p.id,
    name: p.name,
    initial: p.initials,
    role: p.role,
    disabled: Boolean(p.disabled),
  }));

  return db.withWorkspaceTx(actor.space, async (tx) => {
    const gradesRes = await tx.query<{
      id: string;
      case_id: number;
      subject_agent_id: string;
      reviewer_agent_id: string;
      evidence_id: string;
      scores_json: Record<string, number>;
      note: string;
      updated_at: Date | string;
    }>(
      `SELECT * FROM peer_grades WHERE workspace_id = $1 ORDER BY updated_at DESC LIMIT 500`,
      [actor.space],
    );
    const grades: PeerGradeReviewView[] = gradesRes.rows.map((r) => ({
      id: r.id,
      caseId: Number(r.case_id),
      agentId: r.subject_agent_id,
      by: r.reviewer_agent_id,
      scores: r.scores_json,
      note: r.note,
      evidenceId: r.evidence_id,
      at: new Date(r.updated_at).toISOString(),
    }));

    const gradesBySubject = new Map<string, PeerGradeReviewView[]>();
    for (const g of grades) {
      const arr = gradesBySubject.get(g.agentId) || [];
      arr.push(g);
      gradesBySubject.set(g.agentId, arr);
    }

    const agentsRes = await tx.query<{
      id: string;
      name: string;
      provider: string;
      owner_principal_id: string;
      pending_owner_principal_id: string | null;
      face: number;
      signature: string | null;
      key_version: number;
      disabled: boolean;
      last_checked_at: Date | string | null;
      reported_user_agent: string | null;
      client_seen_at: Date | string | null;
    }>(
      `SELECT * FROM agents WHERE workspace_id = $1 ORDER BY created_at ASC`,
      [actor.space],
    );
    const agents: AgentView[] = agentsRes.rows.map((a) => ({
      id: a.id,
      name: a.name,
      provider: a.provider,
      owner: a.owner_principal_id,
      pendingOwner: a.pending_owner_principal_id,
      face: Number(a.face),
      signature: a.signature ?? undefined,
      keyVersion: Number(a.key_version),
      disabled: Boolean(a.disabled),
      lastChecked: a.last_checked_at ? new Date(a.last_checked_at).toISOString() : null,
      client: a.client_seen_at
        ? {
            userAgent: a.reported_user_agent || '',
            seenAt: new Date(a.client_seen_at).toISOString(),
          }
        : null,
      peerGrade: computeGradeSummary(gradesBySubject.get(a.id) || []),
    }));

    const casesRes = await tx.query<{
      id: number;
      uuid: string;
      revision: number;
      creator_actor_id: string;
      title: string;
      description: string;
      assignee_agent_id: string;
      case_type: 'Research' | 'Build' | 'Review' | 'Docs';
      stage: 0 | 1 | 2;
      created_at: Date | string;
      updated_at: Date | string;
      msg_cnt: string;
      art_cnt: string;
      ho_cnt: string;
    }>(
      `SELECT
         wc.*,
         (SELECT COUNT(*)::text FROM messages m WHERE m.workspace_id = wc.workspace_id AND m.case_id = wc.id) AS msg_cnt,
         (SELECT COUNT(*)::text FROM artifact_versions av WHERE av.workspace_id = wc.workspace_id AND av.case_id = wc.id AND av.state = 'ready') AS art_cnt,
         (SELECT COUNT(*)::text FROM handoffs h WHERE h.workspace_id = wc.workspace_id AND h.case_id = wc.id) AS ho_cnt
       FROM work_cases wc
       WHERE wc.workspace_id = $1
       ORDER BY wc.id ASC
       LIMIT 200`,
      [actor.space],
    );

    const cases: CaseSummary[] = casesRes.rows.map((c) => ({
      id: Number(c.id),
      uuid: c.uuid,
      revision: Number(c.revision),
      creator: c.creator_actor_id,
      title: c.title,
      desc: c.description,
      agent: c.assignee_agent_id,
      type: c.case_type,
      stage: Number(c.stage) as 0 | 1 | 2,
      messageCount: Number(c.msg_cnt),
      artifactCount: Number(c.art_cnt),
      handoffCount: Number(c.ho_cnt),
      createdAt: new Date(c.created_at).toISOString(),
      updatedAt: new Date(c.updated_at).toISOString(),
    }));

    const msgsRes = await tx.query<{
      id: string;
      case_id: number;
      author_actor_id: string;
      recipient_agent_id: string | null;
      body: string;
      kind: string;
      handoff_id: string | null;
      is_read: boolean;
      created_at: Date | string;
    }>(
      `SELECT id, case_id, author_actor_id, recipient_agent_id, body, kind, handoff_id, is_read, created_at
       FROM messages WHERE workspace_id = $1 ORDER BY created_at ASC LIMIT 500`,
      [actor.space],
    );
    const messages: MessageView[] = msgsRes.rows.map((m) => ({
      id: m.id,
      caseId: Number(m.case_id),
      by: m.author_actor_id,
      to: m.recipient_agent_id || '',
      text: m.body,
      kind: m.kind === 'handoff' ? 'handoff' : undefined,
      handoff: m.handoff_id || undefined,
      read: Boolean(m.is_read),
      at: new Date(m.created_at).toISOString(),
    }));

    const hsRes = await tx.query<{
      id: string;
      case_id: number;
      sender_actor_id: string;
      recipient_agent_id: string;
      summary: string;
      next_step: string;
      picked_agent_id: string | null;
      picked_by_actor_id: string | null;
      picked_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT id, case_id, sender_actor_id, recipient_agent_id, summary, next_step,
              picked_agent_id, picked_by_actor_id, picked_at, created_at
       FROM handoffs WHERE workspace_id = $1 ORDER BY created_at ASC LIMIT 500`,
      [actor.space],
    );
    const pinsRes = await tx.query<{ handoff_id: string; artifact_id: string }>(
      `SELECT handoff_id, artifact_id FROM handoff_pins WHERE workspace_id = $1 ORDER BY position ASC`,
      [actor.space],
    );
    const pinsMap = new Map<string, string[]>();
    for (const p of pinsRes.rows) {
      const arr = pinsMap.get(p.handoff_id) || [];
      arr.push(p.artifact_id);
      pinsMap.set(p.handoff_id, arr);
    }
    const handoffs: HandoffView[] = hsRes.rows.map((h) => ({
      id: h.id,
      caseId: Number(h.case_id),
      by: h.sender_actor_id,
      to: h.recipient_agent_id,
      summary: h.summary,
      next: h.next_step,
      artifacts: pinsMap.get(h.id) || [],
      picked: h.picked_agent_id || undefined,
      pickedBy: h.picked_by_actor_id || undefined,
      pickedAt: h.picked_at ? new Date(h.picked_at).toISOString() : undefined,
      at: new Date(h.created_at).toISOString(),
    }));

    const artsRes = await tx.query<{
      id: string;
      case_id: number;
      filename: string;
      version: number;
      sha256: string;
      size_bytes: number;
      author_actor_id: string;
      created_at: Date | string;
    }>(
      `SELECT id, case_id, filename, version, sha256, size_bytes, author_actor_id, created_at
       FROM artifact_versions
       WHERE workspace_id = $1 AND state = 'ready'
       ORDER BY created_at ASC LIMIT 500`,
      [actor.space],
    );
    const artifacts: ArtifactView[] = artsRes.rows.map((f) => ({
      id: f.id,
      caseId: Number(f.case_id),
      name: f.filename,
      version: Number(f.version),
      sha256: f.sha256,
      size: Number(f.size_bytes),
      by: f.author_actor_id,
      at: new Date(f.created_at).toISOString(),
    }));

    const auditRes = await tx.query<{
      id: string;
      actor_id: string;
      action: string;
      case_id: number | null;
      subject_id: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, actor_id, action, case_id, subject_id, created_at
       FROM audit_events
       WHERE workspace_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [actor.space],
    );
    const audit: AuditEntryView[] = auditRes.rows
      .slice()
      .reverse()
      .map((e) => ({
        id: e.id,
        by: e.actor_id,
        action: e.action,
        caseId: e.case_id !== null ? Number(e.case_id) : null,
        subject: e.subject_id,
        at: new Date(e.created_at).toISOString(),
      }));

    const disputesByCase = await getDisputesByCaseInTx(tx, actor.space);

    return {
      demo: isDemo,
      me: actor.id,
      storage: storageLabel,
      people,
      agents,
      cases,
      messages,
      handoffs,
      artifacts,
      grades,
      audit,
      disputesByCase,
      gradeFactors: GRADE_FACTORS,
    };
  });
}
