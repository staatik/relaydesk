import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { DbClient } from './client.js';

export interface ImportReport {
  snapshotId: string;
  workspacesImported: number;
  principalsImported: number;
  agentsImported: number;
  casesImported: number;
  messagesImported: number;
  handoffsImported: number;
  artifactsImported: number;
  gradesImported: number;
  votesImported: number;
  objectivesImported: number;
  quarantined: Array<{ kind: string; id: string; reason: string }>;
}

/**
 * Restartable, idempotent importer that migrates a legacy PoC SQLite
 * `workspaces.sqlite` database into the normalized PostgreSQL schema.
 */
export async function importPocSqlite(
  db: DbClient,
  sqlitePath: string,
): Promise<ImportReport> {
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const boards = sqlite
      .prepare('SELECT id, state FROM boards ORDER BY id ASC')
      .all() as Array<{ id: string; state: string }>;
    const users = sqlite
      .prepare('SELECT login, id, space, salt, verifier FROM users ORDER BY login ASC')
      .all() as Array<{
      login: string;
      id: string;
      space: string;
      salt: string;
      verifier: string;
    }>;
    const clients = sqlite
      .prepare('SELECT space, agent, userAgent, seenAt FROM agent_clients')
      .all() as Array<{
      space: string;
      agent: string;
      userAgent: string;
      seenAt: string;
    }>;

    const snapshotDigest = createHash('sha256')
      .update(JSON.stringify({ boards: boards.map((b) => [b.id, b.state.length]), users: users.length }))
      .digest('hex')
      .slice(0, 16);

    const clientMap = new Map<string, { userAgent: string; seenAt: string }>();
    for (const c of clients) {
      clientMap.set(`${c.space}:${c.agent}`, {
        userAgent: c.userAgent,
        seenAt: c.seenAt,
      });
    }

    const userById = new Map(users.map((u) => [u.id, u]));
    const report: ImportReport = {
      snapshotId: snapshotDigest,
      workspacesImported: 0,
      principalsImported: 0,
      agentsImported: 0,
      casesImported: 0,
      messagesImported: 0,
      handoffsImported: 0,
      artifactsImported: 0,
      gradesImported: 0,
      votesImported: 0,
      objectivesImported: 0,
      quarantined: [],
    };

    let maxCaseId = 100;

    await db.withSystemTx(async (tx) => {
      for (const boardRow of boards) {
        const spaceId = boardRow.id;
        let state: any;
        try {
          state = JSON.parse(boardRow.state);
        } catch {
          report.quarantined.push({
            kind: 'workspace',
            id: spaceId,
            reason: 'Malformed board JSON',
          });
          continue;
        }

        const isDemo = Boolean(state.demo);
        await tx.query(
          `INSERT INTO workspaces (id, name, is_demo)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO NOTHING`,
          [spaceId, isDemo ? 'Shared Local Demo' : 'Imported Workspace', isDemo],
        );
        report.workspacesImported++;

        const people: any[] = Array.isArray(state.people) ? state.people : [];
        const validPrincipals = new Set<string>();

        for (let idx = 0; idx < people.length; idx++) {
          const p = people[idx];
          if (!p?.id || !p?.name) {
            report.quarantined.push({
              kind: 'person',
              id: String(p?.id || idx),
              reason: 'Missing person id or name',
            });
            continue;
          }
          const u = userById.get(p.id);
          await tx.query(
            `INSERT INTO principals (id, name, initials, local_username, password_salt, password_verifier)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING`,
            [
              p.id,
              p.name,
              p.initial || p.name.slice(0, 2).toUpperCase(),
              u?.login || null,
              u?.salt || null,
              u?.verifier || null,
            ],
          );
          await tx.query(
            `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
             VALUES ($1, $2, $3, FALSE)
             ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
            [spaceId, p.id, idx === 0 ? 'owner' : 'supervisor'],
          );
          validPrincipals.add(p.id);
          report.principalsImported++;
        }

        const validAgents = new Set<string>();
        for (const a of state.agents || []) {
          if (!a?.id || !a?.owner || !validPrincipals.has(a.owner)) {
            report.quarantined.push({
              kind: 'agent',
              id: String(a?.id || 'unknown'),
              reason: 'Missing or unverified owner principal',
            });
            continue;
          }
          const cl = clientMap.get(`${spaceId}:${a.id}`);
          await tx.query(
            `INSERT INTO agents (
               workspace_id, id, name, provider, owner_principal_id, face,
               signature, key_version, disabled, last_checked_at,
               reported_user_agent, client_seen_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (workspace_id, id) DO NOTHING`,
            [
              spaceId,
              a.id,
              a.name,
              a.provider || 'Device-managed',
              a.owner,
              Number(a.face || 0),
              a.signature || null,
              Number(a.keyVersion || 0),
              Boolean(a.disabled),
              a.lastChecked || null,
              cl?.userAgent || null,
              cl?.seenAt || null,
            ],
          );
          validAgents.add(a.id);
          report.agentsImported++;
        }

        const validCases = new Set<number>();
        for (const c of state.cases || []) {
          const caseId = Number(c?.id);
          if (!Number.isInteger(caseId) || !validAgents.has(c.agent)) {
            report.quarantined.push({
              kind: 'case',
              id: String(c?.id || 'unknown'),
              reason: 'Invalid case ID or missing assignee agent',
            });
            continue;
          }
          if (caseId > maxCaseId) maxCaseId = caseId;

          const ledgerRes = await tx.query<{ target_key: string }>(
            `SELECT target_key FROM import_ledger
             WHERE snapshot_id = $1 AND source_kind = 'case_uuid' AND source_key = $2`,
            ['legacy-v1', `${spaceId}:${caseId}`],
          );
          const caseUuid = ledgerRes.rows[0]?.target_key || randomUUID();
          await tx.query(
            `INSERT INTO import_ledger (snapshot_id, source_kind, source_key, target_key)
             VALUES ('legacy-v1', 'case_uuid', $1, $2)
             ON CONFLICT (snapshot_id, source_kind, source_key) DO NOTHING`,
            [`${spaceId}:${caseId}`, caseUuid],
          );

          const creatorKind = validPrincipals.has(c.creator) ? 'human' : 'agent';
          await tx.query(
            `INSERT INTO work_cases (
               workspace_id, id, uuid, revision, title, description,
               case_type, stage, assignee_agent_id, creator_actor_id, creator_kind
             ) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (workspace_id, id) DO NOTHING`,
            [
              spaceId,
              caseId,
              caseUuid,
              c.title,
              c.desc,
              c.type,
              Number(c.stage),
              c.agent,
              c.creator,
              creatorKind,
            ],
          );
          validCases.add(caseId);
          report.casesImported++;

          // Explicit grant for current assignee and agent creator
          await tx.query(
            `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
             VALUES ($1, $2, $3, $4, 'owner')
             ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
            [spaceId, caseId, c.agent, c.creator],
          );
          if (creatorKind === 'agent' && validAgents.has(c.creator)) {
            await tx.query(
              `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
               VALUES ($1, $2, $3, $3, 'creator')
               ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
              [spaceId, caseId, c.creator],
            );
          }
        }

        // Artifacts first so handoff_pins can reference them
        const validArtifacts = new Set<string>();
        for (const f of state.artifacts || []) {
          if (!f?.id || !validCases.has(Number(f.caseId))) {
            report.quarantined.push({
              kind: 'artifact',
              id: String(f?.id || 'unknown'),
              reason: 'Orphaned artifact case reference',
            });
            continue;
          }
          const authorKind = validPrincipals.has(f.by) ? 'human' : 'agent';
          await tx.query(
            `INSERT INTO artifact_versions (
               workspace_id, case_id, id, object_key, filename, version,
               size_bytes, sha256, author_actor_id, author_kind, state, created_at
             ) VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,'ready',$10)
             ON CONFLICT (workspace_id, id) DO NOTHING`,
            [
              spaceId,
              Number(f.caseId),
              f.id,
              f.name,
              Number(f.version),
              Number(f.size),
              f.sha256,
              f.by,
              authorKind,
              f.at || new Date().toISOString(),
            ],
          );
          validArtifacts.add(f.id);
          report.artifactsImported++;

          for (const v of f.votes || []) {
            await tx.query(
              `INSERT INTO result_votes (
                 workspace_id, case_id, target_type, target_id,
                 reviewer_actor_id, reviewer_kind, vote, reason, updated_at
               ) VALUES ($1,$2,'artifact',$3,$4,$5,$6,$7,$8)
               ON CONFLICT (workspace_id, target_type, target_id, reviewer_actor_id) DO NOTHING`,
              [
                spaceId,
                Number(f.caseId),
                f.id,
                v.by,
                v.kind || (validPrincipals.has(v.by) ? 'human' : 'agent'),
                v.vote,
                v.reason || '',
                v.at || new Date().toISOString(),
              ],
            );
            report.votesImported++;
          }
        }

        // Handoffs (preserve at most one pending per case)
        const handoffsByCase = new Map<number, any[]>();
        for (const h of state.handoffs || []) {
          const cid = Number(h?.caseId);
          if (!validCases.has(cid) || !validAgents.has(h?.to)) {
            report.quarantined.push({
              kind: 'handoff',
              id: String(h?.id || 'unknown'),
              reason: 'Invalid case or recipient agent',
            });
            continue;
          }
          const arr = handoffsByCase.get(cid) || [];
          arr.push(h);
          handoffsByCase.set(cid, arr);
        }

        const validHandoffs = new Set<string>();
        for (const [cid, hs] of handoffsByCase.entries()) {
          for (let i = 0; i < hs.length; i++) {
            const h = hs[i];
            const isLast = i === hs.length - 1;
            const status = h.picked ? 'claimed' : isLast ? 'pending' : 'superseded';
            const senderKind = validPrincipals.has(h.by) ? 'human' : 'agent';

            await tx.query(
              `INSERT INTO handoffs (
                 workspace_id, case_id, id, sender_actor_id, sender_kind,
                 recipient_agent_id, summary, next_step, objectives_json,
                 status, picked_agent_id, picked_by_actor_id, picked_at, created_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
               ON CONFLICT (workspace_id, id) DO NOTHING`,
              [
                spaceId,
                cid,
                h.id,
                h.by,
                senderKind,
                h.to,
                h.summary,
                h.next,
                h.objectives ? JSON.stringify(h.objectives) : null,
                status,
                h.picked || null,
                h.pickedBy || null,
                h.pickedAt || null,
                h.at || new Date().toISOString(),
              ],
            );
            validHandoffs.add(h.id);
            report.handoffsImported++;

            // Explicit handoff grants for sender (if agent) and recipient
            await tx.query(
              `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
               VALUES ($1,$2,$3,$4,'handoff')
               ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
              [spaceId, cid, h.to, h.by],
            );
            if (senderKind === 'agent' && validAgents.has(h.by)) {
              await tx.query(
                `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
                 VALUES ($1,$2,$3,$3,'handoff')
                 ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
                [spaceId, cid, h.by],
              );
            }

            const pins: string[] = Array.isArray(h.artifacts) ? h.artifacts : [];
            for (let pos = 0; pos < pins.length; pos++) {
              const artId = pins[pos]!;
              if (!validArtifacts.has(artId)) continue;
              await tx.query(
                `INSERT INTO handoff_pins (workspace_id, case_id, handoff_id, artifact_id, position)
                 VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT (workspace_id, handoff_id, artifact_id) DO NOTHING`,
                [spaceId, cid, h.id, artId, pos],
              );
            }

            for (const v of h.votes || []) {
              await tx.query(
                `INSERT INTO result_votes (
                   workspace_id, case_id, target_type, target_id,
                   reviewer_actor_id, reviewer_kind, vote, reason, updated_at
                 ) VALUES ($1,$2,'handoff',$3,$4,$5,$6,$7,$8)
                 ON CONFLICT (workspace_id, target_type, target_id, reviewer_actor_id) DO NOTHING`,
                [
                  spaceId,
                  cid,
                  h.id,
                  v.by,
                  v.kind || (validPrincipals.has(v.by) ? 'human' : 'agent'),
                  v.vote,
                  v.reason || '',
                  v.at || new Date().toISOString(),
                ],
              );
              report.votesImported++;
            }
          }
        }

        // Messages
        for (const m of state.messages || []) {
          const cid = Number(m?.caseId);
          if (!validCases.has(cid)) {
            report.quarantined.push({
              kind: 'message',
              id: String(m?.id || 'unknown'),
              reason: 'Orphaned message case reference',
            });
            continue;
          }
          const authorKind = validPrincipals.has(m.by) ? 'human' : 'agent';
          const handoffRef = m.handoff && validHandoffs.has(m.handoff) ? m.handoff : null;
          const recipient = m.to && validAgents.has(m.to) ? m.to : null;
          await tx.query(
            `INSERT INTO messages (
               workspace_id, case_id, id, author_actor_id, author_kind,
               recipient_agent_id, body, kind, handoff_id, objectives_json,
               is_read, created_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (workspace_id, id) DO NOTHING`,
            [
              spaceId,
              cid,
              m.id,
              m.by,
              authorKind,
              recipient,
              m.text,
              handoffRef ? 'handoff' : 'discussion',
              handoffRef,
              m.objectives ? JSON.stringify(m.objectives) : null,
              Boolean(m.read),
              m.at || new Date().toISOString(),
            ],
          );
          report.messagesImported++;

          if (recipient) {
            await tx.query(
              `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
               VALUES ($1,$2,$3,$4,'explicit')
               ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
              [spaceId, cid, recipient, m.by],
            );
          }

          for (const v of m.votes || []) {
            await tx.query(
              `INSERT INTO result_votes (
                 workspace_id, case_id, target_type, target_id,
                 reviewer_actor_id, reviewer_kind, vote, reason, updated_at
               ) VALUES ($1,$2,'message',$3,$4,$5,$6,$7,$8)
               ON CONFLICT (workspace_id, target_type, target_id, reviewer_actor_id) DO NOTHING`,
              [
                spaceId,
                cid,
                m.id,
                v.by,
                v.kind || (validPrincipals.has(v.by) ? 'human' : 'agent'),
                v.vote,
                v.reason || '',
                v.at || new Date().toISOString(),
              ],
            );
            report.votesImported++;
          }
        }

        // Peer Grades
        for (const g of state.grades || []) {
          const cid = Number(g?.caseId);
          if (
            !validCases.has(cid) ||
            !validAgents.has(g.agentId) ||
            !validAgents.has(g.by)
          ) {
            report.quarantined.push({
              kind: 'grade',
              id: String(g?.id || 'unknown'),
              reason: 'Invalid case or peer agent reference',
            });
            continue;
          }
          await tx.query(
            `INSERT INTO peer_grades (
               workspace_id, id, case_id, subject_agent_id, reviewer_agent_id,
               evidence_id, scores_json, note, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (workspace_id, case_id, reviewer_agent_id, subject_agent_id) DO NOTHING`,
            [
              spaceId,
              g.id,
              cid,
              g.agentId,
              g.by,
              g.evidenceId,
              JSON.stringify(g.scores || {}),
              g.note || '',
              g.at || new Date().toISOString(),
            ],
          );
          report.gradesImported++;
        }

        // Objective Reviews
        for (const r of state.objectiveReviews || []) {
          const cid = Number(r?.source?.caseId);
          if (!validCases.has(cid) || !r?.source?.key) {
            report.quarantined.push({
              kind: 'objective_review',
              id: String(r?.source?.key || 'unknown'),
              reason: 'Invalid objective source case reference',
            });
            continue;
          }
          await tx.query(
            `INSERT INTO objective_decisions (
               workspace_id, case_id, passage_key, source_id, source_kind,
               source_by, source_at, quote, source_label, source_scope,
               state, objective_id, objective_label, run_id, run_scope,
               assessment, reviewed_by_actor_id, reviewed_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
             ON CONFLICT (workspace_id, passage_key) DO NOTHING`,
            [
              spaceId,
              cid,
              r.source.key,
              r.source.sourceId || 'case',
              r.source.kind || 'Discussion',
              r.source.by,
              r.source.at || null,
              r.source.quote,
              r.source.label,
              r.source.scope || '',
              r.state,
              r.objectiveId || null,
              r.label || null,
              r.runId || null,
              r.scope || null,
              r.assessment || '',
              r.reviewedBy,
              r.at || new Date().toISOString(),
            ],
          );
          report.objectivesImported++;
        }
      }

      if (maxCaseId >= 101) {
        await tx.query(`SELECT setval('case_display_seq', $1, true)`, [maxCaseId]);
      }
    });

    return report;
  } finally {
    sqlite.close();
  }
}
