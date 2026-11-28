import type { ActorIdentity, DeviceKeyScope } from '@relaydesk/contracts';
import type { DbTx } from '../db/client.js';
import { fail } from '../errors.js';

export interface CaseRow {
  workspace_id: string;
  id: number;
  uuid: string;
  revision: number;
  title: string;
  description: string;
  case_type: 'Research' | 'Build' | 'Review' | 'Docs';
  stage: 0 | 1 | 2;
  assignee_agent_id: string;
  creator_actor_id: string;
  creator_kind: 'human' | 'agent';
  created_at: Date | string;
  updated_at: Date | string;
}

export function assertHuman(actor: ActorIdentity): void {
  if (actor.kind !== 'human') {
    fail(403, 'Supervisor session required.', 'SUPERVISOR_REQUIRED');
  }
}

export function assertAgent(actor: ActorIdentity): void {
  if (actor.kind !== 'agent') {
    fail(403, 'Agent device credential required.', 'AGENT_REQUIRED');
  }
}

export function assertScope(actor: ActorIdentity, scope: DeviceKeyScope): void {
  if (actor.kind === 'human') return;
  if (!actor.scopes || !actor.scopes.includes(scope)) {
    fail(403, `Device credential lacks required scope: ${scope}.`, 'INSUFFICIENT_SCOPE');
  }
}

export async function getActiveAgentOrFail(
  tx: DbTx,
  workspaceId: string,
  agentId: string,
): Promise<{
  id: string;
  name: string;
  owner_principal_id: string;
  disabled: boolean;
}> {
  const res = await tx.query<{
    id: string;
    name: string;
    owner_principal_id: string;
    disabled: boolean;
  }>(
    `SELECT id, name, owner_principal_id, disabled
     FROM agents
     WHERE workspace_id = $1 AND id = $2 AND disabled = FALSE`,
    [workspaceId, agentId],
  );
  const row = res.rows[0];
  if (!row) {
    fail(404, 'Agent unavailable in this workspace.', 'AGENT_NOT_FOUND');
  }
  return row;
}

export async function managesAgent(
  tx: DbTx,
  actor: ActorIdentity,
  agentId: string,
): Promise<boolean> {
  if (actor.kind === 'agent') {
    return actor.id === agentId;
  }
  const res = await tx.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM agents
     WHERE workspace_id = $1 AND id = $2 AND owner_principal_id = $3`,
    [actor.space, agentId, actor.id],
  );
  return res.rowCount > 0;
}

/**
 * Enforces D5 + TM-001:
 * - Active human supervisors in the workspace can view cases in their workspace.
 * - Agents can ONLY read a case if they are currently assigned OR hold an active,
 *   unrevoked row in `case_grants`. Merely being mentioned in a discussion message
 *   never creates implicit access.
 */
export async function readAuthorizedCase(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  forUpdate = false,
): Promise<CaseRow> {
  if (!Number.isInteger(caseId) || caseId < 1) {
    fail(404, 'Case unavailable.', 'CASE_NOT_FOUND');
  }
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const res = await tx.query<CaseRow>(
    `SELECT workspace_id, id, uuid, revision, title, description,
            case_type, stage, assignee_agent_id, creator_actor_id,
            creator_kind, created_at, updated_at
     FROM work_cases
     WHERE workspace_id = $1 AND id = $2${lockClause}`,
    [actor.space, caseId],
  );
  const c = res.rows[0];
  if (!c) {
    fail(404, 'Case unavailable.', 'CASE_NOT_FOUND');
  }

  if (actor.kind === 'human') {
    return c;
  }

  if (c.assignee_agent_id === actor.id) {
    return c;
  }

  const grantRes = await tx.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM case_grants
     WHERE workspace_id = $1 AND case_id = $2 AND agent_id = $3 AND revoked_at IS NULL`,
    [actor.space, caseId, actor.id],
  );
  if (grantRes.rowCount === 0) {
    fail(404, 'Case unavailable.', 'CASE_NOT_FOUND');
  }
  return c;
}

export async function listReadableCaseIds(
  tx: DbTx,
  actor: ActorIdentity,
): Promise<Set<number>> {
  if (actor.kind === 'human') {
    const res = await tx.query<{ id: number }>(
      'SELECT id FROM work_cases WHERE workspace_id = $1',
      [actor.space],
    );
    return new Set(res.rows.map((r) => Number(r.id)));
  }

  const res = await tx.query<{ id: number }>(
    `SELECT DISTINCT wc.id
     FROM work_cases wc
     LEFT JOIN case_grants cg
       ON cg.workspace_id = wc.workspace_id
      AND cg.case_id = wc.id
      AND cg.agent_id = $2
      AND cg.revoked_at IS NULL
     WHERE wc.workspace_id = $1
       AND (wc.assignee_agent_id = $2 OR cg.agent_id IS NOT NULL)`,
    [actor.space, actor.id],
  );
  return new Set(res.rows.map((r) => Number(r.id)));
}

export async function assertCaseOwnerOrSupervisor(
  tx: DbTx,
  actor: ActorIdentity,
  caseRow: CaseRow,
): Promise<void> {
  const ok = await managesAgent(tx, actor, caseRow.assignee_agent_id);
  if (!ok) {
    fail(
      403,
      'Only the assignee or their supervisor may change this case.',
      'NOT_CASE_OWNER',
    );
  }
}

export async function assertCanManageCaseGrants(
  tx: DbTx,
  actor: ActorIdentity,
  caseRow: CaseRow,
): Promise<void> {
  assertHuman(actor);
  if (actor.role === 'owner') return;
  const supervisesAssignee = await managesAgent(
    tx,
    actor,
    caseRow.assignee_agent_id,
  );
  if (!supervisesAssignee) {
    fail(
      403,
      'Only the workspace owner or the assigned agent’s supervisor may grant or revoke case access.',
      'GRANT_FORBIDDEN',
    );
  }
}
