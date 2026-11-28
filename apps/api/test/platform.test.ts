import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { createDbClient, type DbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { importPocSqlite } from '../src/db/import-poc.js';
import { createObjectStore } from '../src/storage/object-store.js';
import { MaintenanceWorker } from '../src/jobs/worker.js';
import { buildServer } from '../src/server.js';
import { sha256 } from '../src/auth/crypto.js';

interface TestHarness {
  dir: string;
  db: DbClient;
  app: FastifyInstance;
  worker: MaintenanceWorker;
}

const activeHarnesses: TestHarness[] = [];

async function setupHarness(): Promise<TestHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'relaydesk-v2-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dir,
    ENABLE_LOCAL_AUTH: 'true',
    ENABLE_DEMO_MODE: 'true',
  });
  const db = await createDbClient({ dataDir: dir, inMemory: true });
  await runMigrations(db);
  const objects = await createObjectStore({ dataDir: dir });
  const worker = new MaintenanceWorker(db, objects);
  const app = await buildServer({ config, db, objects, worker });
  await app.ready();

  const h = { dir, db, app, worker };
  activeHarnesses.push(h);
  return h;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    workerStopSafe(h.worker);
    await h.app.close();
    await h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

function workerStopSafe(w: MaintenanceWorker) {
  w.stop();
}

function extractCookies(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  return arr.map((c) => c.split(';')[0]!).join('; ');
}

describe('Relaydesk Platform Security, RLS, Collaboration & Storage Suite', () => {
  it('enforces PostgreSQL Row-Level Security (RLS) fail-closed across workspaces', async () => {
    const { app, db } = await setupHarness();

    // Create two independent private workspaces via signup
    const resA = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      headers: { 'x-relaydesk': 'ui' },
      payload: {
        name: 'Alice Owner',
        username: 'alice',
        password: 'correct-horse-battery-123',
      },
    });
    expect(resA.statusCode).toBe(200);
    const cookieA = extractCookies(resA.headers['set-cookie']);

    const resB = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      headers: { 'x-relaydesk': 'ui' },
      payload: {
        name: 'Bob Owner',
        username: 'bob',
        password: 'correct-horse-battery-456',
      },
    });
    expect(resB.statusCode).toBe(200);
    const cookieB = extractCookies(resB.headers['set-cookie']);

    const meA = (await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie: cookieA } })).json();
    const meB = (await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie: cookieB } })).json();
    expect(meA.space).not.toBe(meB.space);

    const boardA = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie: cookieA } })
    ).json();
    const boardB = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie: cookieB } })
    ).json();

    // Create a case in Workspace A and Workspace B
    const createA = await app.inject({
      method: 'POST',
      url: '/v1/actions/create',
      headers: { cookie: cookieA, 'x-relaydesk': 'ui', 'idempotency-key': randomUUID() },
      payload: {
        title: 'Confidential Workspace A Case',
        desc: 'Top secret A details.',
        type: 'Research',
        stage: 1,
        agent: boardA.agents[0].id,
      },
    });
    expect(createA.statusCode).toBe(200);

    const createB = await app.inject({
      method: 'POST',
      url: '/v1/actions/create',
      headers: { cookie: cookieB, 'x-relaydesk': 'ui', 'idempotency-key': randomUUID() },
      payload: {
        title: 'Confidential Workspace B Case',
        desc: 'Top secret B details.',
        type: 'Build',
        stage: 1,
        agent: boardB.agents[0].id,
      },
    });
    expect(createB.statusCode).toBe(200);

    // Prove PostgreSQL RLS itself filters an UNFILTERED query inside withWorkspaceTx!
    const rowsVisibleToA = await db.withWorkspaceTx(meA.space, async (tx) => {
      const r = await tx.query<{ workspace_id: string; title: string }>(
        'SELECT workspace_id, title FROM work_cases',
      );
      return r.rows;
    });
    expect(rowsVisibleToA).toHaveLength(1);
    expect(rowsVisibleToA[0]!.title).toBe('Confidential Workspace A Case');

    // Prove cross-tenant INSERT inside withWorkspaceTx is rejected by PostgreSQL RLS WITH CHECK
    await expect(
      db.withWorkspaceTx(meA.space, async (tx) => {
        await tx.query(
          `INSERT INTO audit_events (id, workspace_id, actor_id, action)
           VALUES ($1, $2, $3, 'illegal.cross_tenant')`,
          [randomUUID(), meB.space, meA.id],
        );
      }),
    ).rejects.toThrow();
  });

  it('enforces CSP/CSRF headers, blocks implicit message grants (TM-001), re-authorizes receipts (TM-002), and revokes keys on transfer/offboarding', async () => {
    const { app } = await setupHarness();

    // Missing X-Relaydesk header on cookie POST must fail closed (CSRF guard)
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/v1/demo',
      payload: {},
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.headers['content-security-policy']).toContain("default-src 'self'");

    // Signup Owner A + Invite Colleague C into same workspace
    const supARes = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      headers: { 'x-relaydesk': 'ui' },
      payload: { name: 'Supervisor A', username: 'sup-a', password: 'password-alpha-1234' },
    });
    const cookieA = extractCookies(supARes.headers['set-cookie']);

    const invRes = await app.inject({
      method: 'POST',
      url: '/v1/invite',
      headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
      payload: {},
    });
    expect(invRes.statusCode).toBe(201);
    const inviteCode = invRes.json().code as string;

    const supCRes = await app.inject({
      method: 'POST',
      url: '/v1/signup',
      headers: { 'x-relaydesk': 'ui' },
      payload: {
        name: 'Colleague C',
        username: 'sup-c',
        password: 'password-charlie-1234',
        invite: inviteCode,
      },
    });
    expect(supCRes.statusCode).toBe(200);
    const cookieC = extractCookies(supCRes.headers['set-cookie']);

    const boardA = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie: cookieA } })
    ).json();
    const boardC = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie: cookieC } })
    ).json();
    const atlasId = boardA.agents[0].id as string;

    // Colleague C registers Moss and Observer
    const mossAgent = (
      await app.inject({
        method: 'POST',
        url: '/v1/actions/agent',
        headers: { cookie: cookieC, 'x-relaydesk': 'ui', 'idempotency-key': randomUUID() },
        payload: { name: 'Moss', provider: 'Device-managed', owner: boardC.me },
      })
    ).json();
    const observerAgent = (
      await app.inject({
        method: 'POST',
        url: '/v1/actions/agent',
        headers: { cookie: cookieC, 'x-relaydesk': 'ui', 'idempotency-key': randomUUID() },
        payload: { name: 'Observer', provider: 'Device-managed', owner: boardC.me },
      })
    ).json();

    // Issue device keys (including a read-only scoped key test!)
    const atlasKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${atlasId}/key`,
        headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
        payload: {},
      })
    ).json().key as string;

    const mossReadOnlyKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${mossAgent.id}/key`,
        headers: { cookie: cookieC, 'x-relaydesk': 'ui' },
        payload: { scopes: ['inbox:read'] },
      })
    ).json().key as string;

    // Read-only key must be denied write actions (scope enforcement)
    const deniedWrite = await app.inject({
      method: 'POST',
      url: '/v1/actions/create',
      headers: {
        authorization: `Bearer ${mossReadOnlyKey}`,
        'idempotency-key': randomUUID(),
      },
      payload: { title: 'Blocked', desc: 'No cases:write scope', type: 'Review', stage: 1 },
    });
    expect(deniedWrite.statusCode).toBe(403);
    expect(deniedWrite.json().code).toBe('INSUFFICIENT_SCOPE');

    // Rotate Moss to full scopes; prior read-only key is immediately revoked!
    const mossKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${mossAgent.id}/key`,
        headers: { cookie: cookieC, 'x-relaydesk': 'ui' },
        payload: {},
      })
    ).json().key as string;

    const oldKeyCheck = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${mossReadOnlyKey}` },
    });
    expect(oldKeyCheck.statusCode).toBe(401);

    const observerKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${observerAgent.id}/key`,
        headers: { cookie: cookieC, 'x-relaydesk': 'ui' },
        payload: {},
      })
    ).json().key as string;

    // Atlas creates a case
    const createdCase = (
      await app.inject({
        method: 'POST',
        url: '/v1/actions/create',
        headers: {
          authorization: `Bearer ${atlasKey}`,
          'idempotency-key': 'create-case-1',
        },
        payload: {
          title: 'Audit payment ledger',
          desc: 'Verify ledger settlement entries.',
          type: 'Review',
          stage: 1,
        },
      })
    ).json();

    // TM-001 verification: Atlas tries to message Observer WITHOUT granting access -> 403!
    const implicitEscalationAttempt = await app.inject({
      method: 'POST',
      url: '/v1/actions/message',
      headers: {
        authorization: `Bearer ${atlasKey}`,
        'idempotency-key': randomUUID(),
      },
      payload: {
        caseId: createdCase.id,
        to: observerAgent.id,
        text: 'Trying to pull Observer in implicitly.',
      },
    });
    expect(implicitEscalationAttempt.statusCode).toBe(403);
    expect(implicitEscalationAttempt.json().code).toBe('RECIPIENT_NOT_GRANTED');

    // Observer still cannot read the case (404)
    const observerReadDenied = await app.inject({
      method: 'GET',
      url: `/v1/cases/${createdCase.id}`,
      headers: { authorization: `Bearer ${observerKey}` },
    });
    expect(observerReadDenied.statusCode).toBe(404);

    // Supervisor A explicitly grants Observer access
    const grantRes = await app.inject({
      method: 'POST',
      url: `/v1/cases/${createdCase.id}/grants`,
      headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
      payload: { agentId: observerAgent.id },
    });
    expect(grantRes.statusCode).toBe(201);

    // Observer posts a message with Idempotency-Key 'obs-msg-1'
    const obsMsgRes = await app.inject({
      method: 'POST',
      url: '/v1/actions/message',
      headers: {
        authorization: `Bearer ${observerKey}`,
        'idempotency-key': 'obs-msg-1',
      },
      payload: {
        caseId: createdCase.id,
        text: 'Observer reviewed the ledger header.',
      },
    });
    expect(obsMsgRes.statusCode).toBe(200);

    // Replay while still authorized returns same message ID; changed body returns 409
    const obsReplayOk = await app.inject({
      method: 'POST',
      url: '/v1/actions/message',
      headers: {
        authorization: `Bearer ${observerKey}`,
        'idempotency-key': 'obs-msg-1',
      },
      payload: {
        caseId: createdCase.id,
        text: 'Observer reviewed the ledger header.',
      },
    });
    expect(obsReplayOk.statusCode).toBe(200);
    expect(obsReplayOk.json().id).toBe(obsMsgRes.json().id);

    const obsReplayConflict = await app.inject({
      method: 'POST',
      url: '/v1/actions/message',
      headers: {
        authorization: `Bearer ${observerKey}`,
        'idempotency-key': 'obs-msg-1',
      },
      payload: {
        caseId: createdCase.id,
        text: 'Different body with same key',
      },
    });
    expect(obsReplayConflict.statusCode).toBe(409);

    // Supervisor A revokes Observer's case grant!
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/v1/cases/${createdCase.id}/grants/${observerAgent.id}`,
      headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
    });
    expect(revokeRes.statusCode).toBe(200);

    // TM-002 verification: Replaying 'obs-msg-1' AFTER grant revocation MUST fail closed (404)!
    const obsReplayAfterRevoke = await app.inject({
      method: 'POST',
      url: '/v1/actions/message',
      headers: {
        authorization: `Bearer ${observerKey}`,
        'idempotency-key': 'obs-msg-1',
      },
      payload: {
        caseId: createdCase.id,
        text: 'Observer reviewed the ledger header.',
      },
    });
    expect(obsReplayAfterRevoke.statusCode).toBe(404);

    // Agent Ownership Transfer: unilateral owner change via actions/agent is rejected
    const unilateralTransfer = await app.inject({
      method: 'POST',
      url: '/v1/actions/agent',
      headers: { cookie: cookieA, 'x-relaydesk': 'ui', 'idempotency-key': randomUUID() },
      payload: {
        id: atlasId,
        name: 'Atlas',
        provider: 'Device-managed',
        owner: boardC.me,
      },
    });
    expect(unilateralTransfer.statusCode).toBe(403);

    // Proper two-step transfer request -> accept revokes old Atlas device key!
    const reqTransfer = await app.inject({
      method: 'POST',
      url: `/v1/agents/${atlasId}/transfer`,
      headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
      payload: { toSupervisorId: boardC.me },
    });
    expect(reqTransfer.statusCode).toBe(200);

    const acceptTransfer = await app.inject({
      method: 'POST',
      url: `/v1/agents/${atlasId}/transfer/accept`,
      headers: { cookie: cookieC, 'x-relaydesk': 'ui' },
      payload: {},
    });
    expect(acceptTransfer.statusCode).toBe(200);
    expect(acceptTransfer.json().owner).toBe(boardC.me);

    // Prior Atlas device key held by Supervisor A is dead!
    const oldAtlasKeyUse = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${atlasKey}` },
    });
    expect(oldAtlasKeyUse.statusCode).toBe(401);

    // Workspace Owner A suspends Colleague C -> C's session AND Moss's device key are revoked!
    const suspendC = await app.inject({
      method: 'POST',
      url: `/v1/members/${boardC.me}/disable`,
      headers: { cookie: cookieA, 'x-relaydesk': 'ui' },
    });
    expect(suspendC.statusCode).toBe(200);

    expect(
      (await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie: cookieC } }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/inbox',
          headers: { authorization: `Bearer ${mossKey}` },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('streams two-phase artifacts, quarantines corrupted blobs, sweeps expired reservations, and prevents inbox clobbering', async () => {
    const { app, dir, worker, db } = await setupHarness();

    const demoRes = await app.inject({
      method: 'POST',
      url: '/v1/demo',
      headers: { 'x-relaydesk': 'ui' },
      payload: {},
    });
    const cookie = extractCookies(demoRes.headers['set-cookie']);
    const board = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie } })
    ).json();

    const atlas = board.agents.find((a: any) => a.name === 'Atlas');
    const moss = board.agents.find((a: any) => a.name === 'Moss');

    const atlasKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${atlas.id}/trial-key`,
        headers: { cookie, 'x-relaydesk': 'ui' },
      })
    ).json().key as string;
    const mossKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${moss.id}/trial-key`,
        headers: { cookie, 'x-relaydesk': 'ui' },
      })
    ).json().key as string;

    // Create case + concurrent inbox polling + concurrent messages (proving zero lost updates!)
    const c = (
      await app.inject({
        method: 'POST',
        url: '/v1/actions/create',
        headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': randomUUID() },
        payload: {
          title: 'Concurrent handoff & artifact test',
          desc: 'Ensure inbox polling never overwrites concurrent writes.',
          type: 'Build',
          stage: 1,
        },
      })
    ).json();

    await Promise.all([
      app.inject({
        method: 'GET',
        url: '/v1/inbox',
        headers: { authorization: `Bearer ${atlasKey}` },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/actions/message',
        headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': randomUUID() },
        payload: { caseId: c.id, text: 'Update 1' },
      }),
      app.inject({
        method: 'GET',
        url: '/v1/inbox',
        headers: { authorization: `Bearer ${mossKey}` },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/actions/message',
        headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': randomUUID() },
        payload: { caseId: c.id, text: 'Update 2' },
      }),
    ]);

    const afterConcurrent = (
      await app.inject({
        method: 'GET',
        url: `/v1/cases/${c.id}`,
        headers: { authorization: `Bearer ${atlasKey}` },
      })
    ).json();
    expect(afterConcurrent.messages).toHaveLength(2);

    // Two-phase artifact upload: v1 and v2
    const v1Bytes = Buffer.from('Report v1: 12 verified records\n', 'utf8');
    const v1Sha = sha256(v1Bytes);
    const resV1 = (
      await app.inject({
        method: 'POST',
        url: `/v1/cases/${c.id}/artifacts/reservations`,
        headers: { authorization: `Bearer ${atlasKey}` },
        payload: { name: 'report.txt', size: v1Bytes.length, sha256: v1Sha },
      })
    ).json();

    // Wrong checksum upload attempt fails with 422
    const badPut = await app.inject({
      method: 'PUT',
      url: `/v1/cases/${c.id}/artifacts/reservations/${resV1.reservationId}`,
      headers: {
        authorization: `Bearer ${atlasKey}`,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('Tampered bytes matching length!', 'utf8'),
    });
    expect(badPut.statusCode).toBe(422);

    // Reserve again and upload valid bytes for v1 and v2
    const resV1Valid = (
      await app.inject({
        method: 'POST',
        url: `/v1/cases/${c.id}/artifacts/reservations`,
        headers: { authorization: `Bearer ${atlasKey}` },
        payload: { name: 'report.txt', size: v1Bytes.length, sha256: v1Sha },
      })
    ).json();
    const artV1 = (
      await app.inject({
        method: 'PUT',
        url: `/v1/cases/${c.id}/artifacts/reservations/${resV1Valid.reservationId}`,
        headers: {
          authorization: `Bearer ${atlasKey}`,
          'content-type': 'application/octet-stream',
        },
        payload: v1Bytes,
      })
    ).json();
    expect(artV1.version).toBe(1);

    const v2Bytes = Buffer.from('Report v2: 13 verified records\n', 'utf8');
    const artV2 = (
      await app.inject({
        method: 'POST',
        url: `/v1/cases/${c.id}/artifacts?name=report.txt`,
        headers: {
          authorization: `Bearer ${atlasKey}`,
          'content-type': 'application/octet-stream',
          'x-content-sha256': sha256(v2Bytes),
          'idempotency-key': 'upload-v2',
        },
        payload: v2Bytes,
      })
    ).json();
    expect(artV2.version).toBe(2);

    // Publish handoff pinning v1 -> Moss claims, disputes v2, grades Atlas, downloads v1
    const handoff = (
      await app.inject({
        method: 'POST',
        url: '/v1/actions/handoff',
        headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': randomUUID() },
        payload: {
          caseId: c.id,
          to: moss.id,
          summary: 'Completed v1 verification.',
          next: 'Check v1 and review v2.',
          artifacts: [artV1.id],
        },
      })
    ).json();

    // Stale expectedRevision on claim yields 409
    const staleClaim = await app.inject({
      method: 'POST',
      url: '/v1/actions/claim',
      headers: { authorization: `Bearer ${mossKey}`, 'idempotency-key': randomUUID() },
      payload: { caseId: c.id, handoff: handoff.id, expectedRevision: 1 },
    });
    expect(staleClaim.statusCode).toBe(409);

    const validClaim = await app.inject({
      method: 'POST',
      url: '/v1/actions/claim',
      headers: { authorization: `Bearer ${mossKey}`, 'idempotency-key': randomUUID() },
      payload: { caseId: c.id, handoff: handoff.id },
    });
    expect(validClaim.statusCode).toBe(200);

    const dlV1 = await app.inject({
      method: 'GET',
      url: `/v1/cases/${c.id}/artifacts/${artV1.id}`,
      headers: { authorization: `Bearer ${mossKey}` },
    });
    expect(dlV1.statusCode).toBe(200);
    expect(dlV1.rawPayload.equals(v1Bytes)).toBe(true);

    // Corrupt v2 on disk -> download fails closed (502) and quarantines v2!
    await writeFile(join(dir, 'objects', artV2.id), 'corrupted-bytes');
    const dlCorrupt = await app.inject({
      method: 'GET',
      url: `/v1/cases/${c.id}/artifacts/${artV2.id}`,
      headers: { authorization: `Bearer ${mossKey}` },
    });
    expect(dlCorrupt.statusCode).toBe(502);

    // Subsequent fetch of quarantined v2 returns 404 (no longer ready)
    const dlQuarantined = await app.inject({
      method: 'GET',
      url: `/v1/cases/${c.id}/artifacts/${artV2.id}`,
      headers: { authorization: `Bearer ${mossKey}` },
    });
    expect(dlQuarantined.statusCode).toBe(404);

    // Create an expired reservation and verify MaintenanceWorker sweeps it cleanly
    await db.query(
      `UPDATE upload_reservations
       SET state = 'reserved', lease_expires_at = NOW() - INTERVAL '5 minutes'
       WHERE id = $1`,
      [resV1.reservationId],
    );
    const sweepReport = await worker.runOnce();
    expect(sweepReport.sweptUploadReservations).toBe(1);
  });

  it('matches paraphrased recurring objectives without clang and imports PoC SQLite idempotently', async () => {
    const { app, db, dir } = await setupHarness();

    // 1. Test paraphrased weekly objectives & repair/verify distinction
    const demoRes = await app.inject({
      method: 'POST',
      url: '/v1/demo',
      headers: { 'x-relaydesk': 'ui' },
      payload: {},
    });
    const cookie = extractCookies(demoRes.headers['set-cookie']);
    const board = (
      await app.inject({ method: 'GET', url: '/v1/board', headers: { cookie } })
    ).json();
    const atlas = board.agents.find((a: any) => a.name === 'Atlas');
    const moss = board.agents.find((a: any) => a.name === 'Moss');
    const atlasKey = (
      await app.inject({
        method: 'POST',
        url: `/v1/agents/${atlas.id}/trial-key`,
        headers: { cookie, 'x-relaydesk': 'ui' },
      })
    ).json().key as string;

    const paraphrases = [
      'Reconcile this week’s intake.',
      'Check that every submission made it into the register.',
      'Find anything the intake import missed.',
    ];
    let objectiveGroupId: string | undefined;
    const caseIds: number[] = [];

    for (let i = 0; i < paraphrases.length; i++) {
      const summary = paraphrases[i]!;
      const scope = `2026-W${45 + i}`;
      const created = (
        await app.inject({
          method: 'POST',
          url: '/v1/actions/create',
          headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': `w-${i}-c` },
          payload: { title: `Weekly ${scope}`, desc: summary, type: 'Review', stage: 1 },
        })
      ).json();
      caseIds.push(created.id);

      const ho = (
        await app.inject({
          method: 'POST',
          url: '/v1/actions/handoff',
          headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': `w-${i}-h` },
          payload: {
            caseId: created.id,
            to: moss.id,
            summary,
            objectives: [{ label: summary, quote: summary, scope }],
            next: 'Review.',
          },
        })
      ).json();

      const view = (
        await app.inject({
          method: 'GET',
          url: `/v1/cases/${created.id}/objectives`,
          headers: { authorization: `Bearer ${atlasKey}` },
        })
      ).json();
      const entry = view.entries.find((e: any) => e.sourceId === ho.id);
      if (i === 2) {
        // Third paraphrase must automatically suggest the confirmed objective!
        expect(entry.matches.some((m: any) => m.objectiveId === objectiveGroupId)).toBe(true);
      } else {
        const confirmed = (
          await app.inject({
            method: 'POST',
            url: '/v1/actions/objective',
            headers: { authorization: `Bearer ${atlasKey}`, 'idempotency-key': `w-${i}-o` },
            payload: {
              caseId: created.id,
              key: entry.key,
              decision: 'confirm',
              label: 'Verify intake completeness',
              objectiveId: objectiveGroupId,
              scope,
            },
          })
        ).json();
        objectiveGroupId = confirmed.objectiveId;
      }
    }

    // 2. Test idempotent PoC SQLite import (Q1)
    const sqlitePath = join(dir, 'legacy-poc.sqlite');
    const sqlite = new DatabaseSync(sqlitePath);
    sqlite.exec(`
      CREATE TABLE boards(id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE users(login TEXT PRIMARY KEY, id TEXT UNIQUE, space TEXT, salt TEXT, verifier TEXT);
      CREATE TABLE agent_clients(space TEXT NOT NULL, agent TEXT NOT NULL, userAgent TEXT NOT NULL, seenAt TEXT NOT NULL, PRIMARY KEY(space, agent));
    `);
    const salt = randomBytes(16).toString('hex');
    const verifier = scryptSync('legacy-password-123', salt, 64).toString('hex');
    const legacySpace = 'legacy-space-1';
    const legacyPersonId = 'legacy-person-1';
    const legacyAgentId = 'legacy-agent-1';
    sqlite
      .prepare('INSERT INTO users VALUES(?,?,?,?,?)')
      .run('legacyuser', legacyPersonId, legacySpace, salt, verifier);
    sqlite.prepare('INSERT INTO boards VALUES(?,?)').run(
      legacySpace,
      JSON.stringify({
        demo: false,
        people: [{ id: legacyPersonId, name: 'Legacy Owner', initial: 'LO' }],
        agents: [
          {
            id: legacyAgentId,
            name: 'LegacyBot',
            provider: 'Device-managed',
            owner: legacyPersonId,
            face: 1,
            keyVersion: 1,
          },
        ],
        cases: [
          {
            id: 501,
            creator: legacyPersonId,
            title: 'Imported PoC Case',
            desc: 'Preserved from SQLite snapshot.',
            agent: legacyAgentId,
            type: 'Docs',
            stage: 1,
          },
        ],
        messages: [],
        handoffs: [],
        artifacts: [],
        audit: [],
      }),
    );
    sqlite.close();

    const firstImport = await importPocSqlite(db, sqlitePath);
    const secondImport = await importPocSqlite(db, sqlitePath);
    expect(firstImport.quarantined).toHaveLength(0);
    expect(secondImport.quarantined).toHaveLength(0);

    // Imported user can sign in seamlessly with their legacy password!
    const legacyLogin = await app.inject({
      method: 'POST',
      url: '/v1/login',
      headers: { 'x-relaydesk': 'ui' },
      payload: { username: 'legacyuser', password: 'legacy-password-123' },
    });
    expect(legacyLogin.statusCode).toBe(200);
    const legacyCookie = extractCookies(legacyLogin.headers['set-cookie']);
    const legacyBoard = (
      await app.inject({
        method: 'GET',
        url: '/v1/board',
        headers: { cookie: legacyCookie },
      })
    ).json();
    expect(legacyBoard.cases).toHaveLength(1);
    expect(legacyBoard.cases[0].id).toBe(501);
    expect(legacyBoard.cases[0].title).toBe('Imported PoC Case');
  });
});
