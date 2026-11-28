import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type {
  ActorIdentity,
  ArtifactView,
  UploadReservationResponse,
} from '@relaydesk/contracts';
import { sha256 } from '../auth/crypto.js';
import {
  assertCaseOwnerOrSupervisor,
  assertScope,
  readAuthorizedCase,
} from '../auth/policy.js';
import type { AppConfig } from '../config.js';
import type { DbClient, DbTx } from '../db/client.js';
import { AppError, cleanText, fail } from '../errors.js';
import type { ObjectStore } from '../storage/object-store.js';

function validateDisplayFilename(raw: string | null | undefined): string {
  const name = cleanText(raw, 120, 'filename');
  if (/[\x00-\x1f\x7f/\\]/.test(name)) {
    fail(400, 'Invalid filename.', 'INVALID_FILENAME');
  }
  return name;
}

async function assertArtifactQuotaInTx(
  tx: DbTx,
  workspaceId: string,
  incomingSize: number,
  config: AppConfig,
): Promise<void> {
  if (incomingSize > config.maxArtifactBytes) {
    fail(413, 'Payload too large.', 'PAYLOAD_TOO_LARGE');
  }
  const usageRes = await tx.query<{ ready_cnt: string; total_bytes: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM artifact_versions WHERE workspace_id = $1 AND state = 'ready') AS ready_cnt,
       (
         COALESCE((SELECT SUM(size_bytes) FROM artifact_versions WHERE workspace_id = $1 AND state = 'ready'), 0) +
         COALESCE((SELECT SUM(expected_size) FROM upload_reservations WHERE workspace_id = $1 AND state = 'reserved' AND lease_expires_at > NOW()), 0)
       )::text AS total_bytes`,
    [workspaceId],
  );
  const count = Number(usageRes.rows[0]?.ready_cnt || 0);
  const bytes = Number(usageRes.rows[0]?.total_bytes || 0);
  if (
    count >= config.workspaceArtifactCountQuota ||
    bytes + incomingSize > config.workspaceArtifactBytesQuota
  ) {
    fail(429, 'Workspace artifact quota reached.', 'QUOTA_EXCEEDED');
  }
}

export async function reserveArtifactUpload(options: {
  db: DbClient;
  config: AppConfig;
  actor: ActorIdentity;
  caseId: number;
  name: string;
  size: number;
  expectedSha256: string;
}): Promise<UploadReservationResponse> {
  if (options.actor.kind === 'agent') {
    assertScope(options.actor, 'artifacts:write');
  }
  const filename = validateDisplayFilename(options.name);
  if (!/^[a-f0-9]{64}$/.test(options.expectedSha256)) {
    fail(400, 'Expected lowercase hex SHA-256 digest.', 'INVALID_CHECKSUM');
  }

  return options.db.withWorkspaceTx(options.actor.space, async (tx) => {
    const c = await readAuthorizedCase(tx, options.actor, options.caseId, true);
    await assertCaseOwnerOrSupervisor(tx, options.actor, c);
    await assertArtifactQuotaInTx(tx, options.actor.space, options.size, options.config);

    const reservationId = randomUUID();
    const objectKey = randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await tx.query(
      `INSERT INTO upload_reservations (
         workspace_id, case_id, id, object_key, filename, expected_size,
         expected_sha256, uploader_actor_id, uploader_kind, state, lease_expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'reserved',$10)`,
      [
        options.actor.space,
        c.id,
        reservationId,
        objectKey,
        filename,
        options.size,
        options.expectedSha256,
        options.actor.id,
        options.actor.kind,
        expiresAt,
      ],
    );

    return {
      reservationId,
      caseId: c.id,
      name: filename,
      size: options.size,
      sha256: options.expectedSha256,
      expiresAt,
    };
  });
}

export async function finalizeReservedUpload(options: {
  db: DbClient;
  objects: ObjectStore;
  config: AppConfig;
  actor: ActorIdentity;
  caseId: number;
  reservationId: string;
  stream: Readable;
}): Promise<ArtifactView> {
  if (options.actor.kind === 'agent') {
    assertScope(options.actor, 'artifacts:write');
  }

  // 1. Inspect reservation under tenant RLS before streaming bytes
  const reservation = await options.db.withWorkspaceTx(
    options.actor.space,
    async (tx) => {
      const c = await readAuthorizedCase(tx, options.actor, options.caseId);
      await assertCaseOwnerOrSupervisor(tx, options.actor, c);
      const res = await tx.query<{
        id: string;
        object_key: string;
        filename: string;
        expected_size: number;
        expected_sha256: string;
        uploader_actor_id: string;
        state: string;
        artifact_id: string | null;
        lease_expires_at: Date | string;
      }>(
        `SELECT id, object_key, filename, expected_size, expected_sha256,
                uploader_actor_id, state, artifact_id, lease_expires_at
         FROM upload_reservations
         WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
        [options.actor.space, c.id, options.reservationId],
      );
      const row = res.rows[0];
      if (!row || row.uploader_actor_id !== options.actor.id) {
        fail(404, 'Upload reservation unavailable.', 'RESERVATION_NOT_FOUND');
      }
      if (row.state === 'ready' && row.artifact_id) {
        const existing = await getArtifactByIdInTx(
          tx,
          options.actor,
          c.id,
          row.artifact_id,
        );
        return { alreadyReady: existing, row: null };
      }
      if (
        row.state !== 'reserved' ||
        new Date(row.lease_expires_at).getTime() <= Date.now()
      ) {
        fail(409, 'Upload reservation expired or already closed.', 'RESERVATION_CLOSED');
      }
      return { alreadyReady: null, row };
    },
  );

  if (reservation.alreadyReady) {
    // Drain unused stream cleanly
    options.stream.resume();
    return reservation.alreadyReady;
  }

  const resRow = reservation.row!;
  let uploaded = false;
  let committed = false;

  try {
    const putResult = await options.objects.putStream(
      resRow.object_key,
      options.stream,
      Math.min(options.config.maxArtifactBytes, Number(resRow.expected_size)),
    );
    uploaded = true;

    if (putResult.sizeBytes !== Number(resRow.expected_size)) {
      fail(422, 'Uploaded byte length did not match reservation.', 'SIZE_MISMATCH');
    }
    if (putResult.sha256 !== resRow.expected_sha256) {
      fail(422, 'SHA-256 mismatch.', 'CHECKSUM_MISMATCH');
    }

    const artifact = await options.db.withWorkspaceTx(
      options.actor.space,
      async (tx) => {
        // Lock case row to serialize per-case version allocation and recheck ownership
        const c = await readAuthorizedCase(tx, options.actor, options.caseId, true);
        await assertCaseOwnerOrSupervisor(tx, options.actor, c);

        const verRes = await tx.query<{ next_ver: string }>(
          `SELECT (COALESCE(MAX(version), 0) + 1)::text AS next_ver
           FROM artifact_versions
           WHERE workspace_id = $1 AND case_id = $2 AND filename = $3`,
          [options.actor.space, c.id, resRow.filename],
        );
        const version = Number(verRes.rows[0]?.next_ver || 1);
        const artifactId = resRow.object_key;

        const updatedRes = await tx.query(
          `UPDATE upload_reservations
           SET state = 'ready', artifact_id = $4, finalized_at = NOW()
           WHERE workspace_id = $1 AND case_id = $2 AND id = $3 AND state = 'reserved'`,
          [options.actor.space, c.id, resRow.id, artifactId],
        );
        if (updatedRes.rowCount === 0) {
          fail(409, 'Upload reservation already finalized.', 'RESERVATION_CONFLICT');
        }

        const inserted = await tx.query<{ created_at: Date | string }>(
          `INSERT INTO artifact_versions (
             workspace_id, case_id, id, object_key, filename, version,
             size_bytes, sha256, author_actor_id, author_kind, state, verified_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',NOW())
           RETURNING created_at`,
          [
            options.actor.space,
            c.id,
            artifactId,
            resRow.object_key,
            resRow.filename,
            version,
            putResult.sizeBytes,
            putResult.sha256,
            options.actor.id,
            options.actor.kind,
          ],
        );

        await tx.query(
          `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
           VALUES ($1, $2, $3, 'artifact.uploaded', $4, $5)`,
          [randomUUID(), options.actor.space, options.actor.id, c.id, artifactId],
        );

        return {
          id: artifactId,
          caseId: c.id,
          name: resRow.filename,
          version,
          sha256: putResult.sha256,
          size: putResult.sizeBytes,
          by: options.actor.id,
          at: new Date(inserted.rows[0]!.created_at).toISOString(),
        };
      },
    );

    committed = true;
    return artifact;
  } finally {
    if (!committed) {
      if (uploaded) {
        await options.objects.remove(resRow.object_key);
      }
      await options.db
        .withWorkspaceTx(options.actor.space, async (tx) => {
          await tx.query(
            `UPDATE upload_reservations
             SET state = 'aborted', finalized_at = NOW()
             WHERE workspace_id = $1 AND id = $2 AND state = 'reserved'`,
            [options.actor.space, resRow.id],
          );
        })
        .catch(() => {});
    }
  }
}

/**
 * Streaming single-call upload (`POST /v1/cases/:caseId/artifacts?name=...`)
 * built on top of durable `upload_reservations` and re-authorized `command_receipts`.
 * Checks receipt BEFORE writing any bytes to object storage (eliminating wasted orphan puts on retry).
 */
export async function uploadArtifactDirect(options: {
  db: DbClient;
  objects: ObjectStore;
  config: AppConfig;
  actor: ActorIdentity;
  caseId: number;
  rawName: string | undefined;
  expectedSha256Header: string | undefined;
  idempotencyKey: string | undefined;
  contentLengthHeader: string | undefined;
  stream: Readable;
}): Promise<{ statusCode: number; artifact: ArtifactView }> {
  if (options.actor.kind === 'agent') {
    assertScope(options.actor, 'artifacts:write');
  }
  const filename = validateDisplayFilename(options.rawName);
  const reqKey = cleanText(options.idempotencyKey, 150, 'Idempotency-Key');
  const expectedSha = cleanText(
    options.expectedSha256Header,
    64,
    'X-Content-SHA256',
  ).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    fail(422, 'SHA-256 mismatch.', 'CHECKSUM_MISMATCH');
  }
  if (
    options.contentLengthHeader &&
    Number(options.contentLengthHeader) > options.config.maxArtifactBytes
  ) {
    fail(413, 'Payload too large.', 'PAYLOAD_TOO_LARGE');
  }

  const fingerprint = sha256(
    `/v1/cases/${options.caseId}/artifacts\n${filename}\n${expectedSha}`,
  );

  // 1. Check idempotency receipt BEFORE streaming/writing bytes to blob store!
  const precheck = await options.db.withWorkspaceTx(
    options.actor.space,
    async (tx) => {
      const existingRes = await tx.query<{
        fingerprint: string;
        resource_id: string;
        status_code: number;
      }>(
        `SELECT fingerprint, resource_id, status_code
         FROM command_receipts
         WHERE workspace_id = $1 AND actor_id = $2 AND request_key = $3
           AND expires_at > NOW()`,
        [options.actor.space, options.actor.id, reqKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          fail(
            409,
            'This request ID already identifies a different operation.',
            'IDEMPOTENCY_CONFLICT',
          );
        }
        const art = await getArtifactByIdInTx(
          tx,
          options.actor,
          options.caseId,
          existing.resource_id,
        );
        return { replayed: art, reservation: null };
      }

      const c = await readAuthorizedCase(tx, options.actor, options.caseId, true);
      await assertCaseOwnerOrSupervisor(tx, options.actor, c);
      await assertArtifactQuotaInTx(tx, options.actor.space, 0, options.config);

      const reservationId = randomUUID();
      const objectKey = randomUUID();
      const leaseExpires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      await tx.query(
        `INSERT INTO upload_reservations (
           workspace_id, case_id, id, object_key, filename, expected_size,
           expected_sha256, uploader_actor_id, uploader_kind, state, lease_expires_at
         ) VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,'reserved',$9)`,
        [
          options.actor.space,
          c.id,
          reservationId,
          objectKey,
          filename,
          expectedSha,
          options.actor.id,
          options.actor.kind,
          leaseExpires,
        ],
      );
      return {
        replayed: null,
        reservation: { id: reservationId, objectKey, caseId: c.id },
      };
    },
  );

  if (precheck.replayed) {
    options.stream.resume();
    return { statusCode: 201, artifact: precheck.replayed };
  }

  const resInfo = precheck.reservation!;
  let uploaded = false;
  let kept = false;

  try {
    const putResult = await options.objects.putStream(
      resInfo.objectKey,
      options.stream,
      options.config.maxArtifactBytes,
    );
    uploaded = true;

    if (putResult.sha256 !== expectedSha) {
      fail(422, 'SHA-256 mismatch.', 'CHECKSUM_MISMATCH');
    }

    const finalized = await options.db.withWorkspaceTx(
      options.actor.space,
      async (tx) => {
        // Re-check receipt in case of concurrent identical request race
        const raceReceipt = await tx.query<{
          fingerprint: string;
          resource_id: string;
        }>(
          `SELECT fingerprint, resource_id
           FROM command_receipts
           WHERE workspace_id = $1 AND actor_id = $2 AND request_key = $3
             AND expires_at > NOW()`,
          [options.actor.space, options.actor.id, reqKey],
        );
        if (raceReceipt.rows[0]) {
          if (raceReceipt.rows[0].fingerprint !== fingerprint) {
            fail(
              409,
              'This request ID already identifies a different operation.',
              'IDEMPOTENCY_CONFLICT',
            );
          }
          await tx.query(
            `UPDATE upload_reservations SET state = 'aborted', finalized_at = NOW()
             WHERE workspace_id = $1 AND id = $2`,
            [options.actor.space, resInfo.id],
          );
          const art = await getArtifactByIdInTx(
            tx,
            options.actor,
            options.caseId,
            raceReceipt.rows[0].resource_id,
          );
          return { art, keptCurrentObject: false };
        }

        const c = await readAuthorizedCase(tx, options.actor, options.caseId, true);
        await assertCaseOwnerOrSupervisor(tx, options.actor, c);
        await assertArtifactQuotaInTx(
          tx,
          options.actor.space,
          putResult.sizeBytes,
          options.config,
        );

        const verRes = await tx.query<{ next_ver: string }>(
          `SELECT (COALESCE(MAX(version), 0) + 1)::text AS next_ver
           FROM artifact_versions
           WHERE workspace_id = $1 AND case_id = $2 AND filename = $3`,
          [options.actor.space, c.id, filename],
        );
        const version = Number(verRes.rows[0]?.next_ver || 1);
        const artifactId = resInfo.objectKey;

        await tx.query(
          `UPDATE upload_reservations
           SET state = 'ready', expected_size = $3, artifact_id = $4, finalized_at = NOW()
           WHERE workspace_id = $1 AND id = $2`,
          [options.actor.space, resInfo.id, putResult.sizeBytes, artifactId],
        );

        const ins = await tx.query<{ created_at: Date | string }>(
          `INSERT INTO artifact_versions (
             workspace_id, case_id, id, object_key, filename, version,
             size_bytes, sha256, author_actor_id, author_kind, state, verified_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',NOW())
           RETURNING created_at`,
          [
            options.actor.space,
            c.id,
            artifactId,
            resInfo.objectKey,
            filename,
            version,
            putResult.sizeBytes,
            putResult.sha256,
            options.actor.id,
            options.actor.kind,
          ],
        );

        await tx.query(
          `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id)
           VALUES ($1, $2, $3, 'artifact.uploaded', $4, $5)`,
          [randomUUID(), options.actor.space, options.actor.id, c.id, artifactId],
        );

        const expiresAt = new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1000,
        ).toISOString();
        await tx.query(
          `INSERT INTO command_receipts (
             workspace_id, actor_id, request_key, fingerprint, operation,
             case_id, resource_id, status_code, response_meta, expires_at
           ) VALUES ($1,$2,$3,$4,'artifact.upload',$5,$6,201,'{}'::jsonb,$7)`,
          [
            options.actor.space,
            options.actor.id,
            reqKey,
            fingerprint,
            c.id,
            artifactId,
            expiresAt,
          ],
        );

        return {
          art: {
            id: artifactId,
            caseId: c.id,
            name: filename,
            version,
            sha256: putResult.sha256,
            size: putResult.sizeBytes,
            by: options.actor.id,
            at: new Date(ins.rows[0]!.created_at).toISOString(),
          },
          keptCurrentObject: true,
        };
      },
    );

    kept = finalized.keptCurrentObject;
    return { statusCode: 201, artifact: finalized.art };
  } finally {
    if (!kept) {
      if (uploaded) {
        await options.objects.remove(resInfo.objectKey);
      }
      await options.db
        .withWorkspaceTx(options.actor.space, async (tx) => {
          await tx.query(
            `UPDATE upload_reservations
             SET state = 'aborted', finalized_at = NOW()
             WHERE workspace_id = $1 AND id = $2 AND state = 'reserved'`,
            [options.actor.space, resInfo.id],
          );
        })
        .catch(() => {});
    }
  }
}

export async function getArtifactByIdInTx(
  tx: DbTx,
  actor: ActorIdentity,
  caseId: number,
  artifactId: string,
): Promise<ArtifactView> {
  await readAuthorizedCase(tx, actor, caseId);
  const res = await tx.query<{
    id: string;
    case_id: number;
    filename: string;
    version: number;
    sha256: string;
    size_bytes: number;
    author_actor_id: string;
    created_at: Date | string;
    state: string;
  }>(
    `SELECT id, case_id, filename, version, sha256, size_bytes, author_actor_id, created_at, state
     FROM artifact_versions
     WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
    [actor.space, caseId, artifactId],
  );
  const row = res.rows[0];
  if (!row || row.state !== 'ready') {
    fail(404, 'Artifact unavailable.', 'ARTIFACT_NOT_FOUND');
  }
  return {
    id: row.id,
    caseId: Number(row.case_id),
    name: row.filename,
    version: Number(row.version),
    sha256: row.sha256,
    size: Number(row.size_bytes),
    by: row.author_actor_id,
    at: new Date(row.created_at).toISOString(),
  };
}

export async function downloadVerifiedArtifact(options: {
  db: DbClient;
  objects: ObjectStore;
  config: AppConfig;
  actor: ActorIdentity;
  caseId: number;
  artifactId: string;
  reverifyCredential: () => Promise<void>;
}): Promise<{
  filename: string;
  sha256: string;
  bytes: Buffer;
}> {
  if (options.actor.kind === 'agent') {
    assertScope(options.actor, 'artifacts:read');
  }

  const meta = await options.db.withWorkspaceTx(options.actor.space, async (tx) => {
    await readAuthorizedCase(tx, options.actor, options.caseId);
    const res = await tx.query<{
      id: string;
      object_key: string;
      filename: string;
      sha256: string;
      size_bytes: number;
      state: string;
    }>(
      `SELECT id, object_key, filename, sha256, size_bytes, state
       FROM artifact_versions
       WHERE workspace_id = $1 AND case_id = $2 AND id = $3`,
      [options.actor.space, options.caseId, options.artifactId],
    );
    const row = res.rows[0];
    if (!row || row.state !== 'ready') {
      fail(404, 'Artifact unavailable.', 'ARTIFACT_NOT_FOUND');
    }
    return row;
  });

  let bytes: Buffer;
  try {
    bytes = await options.objects.getVerifiedBuffer(
      meta.object_key,
      meta.sha256,
      options.config.maxArtifactBytes,
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'INTEGRITY_ERROR') {
      // Quarantine corrupted object and record an integrity incident before failing closed
      await options.db
        .withWorkspaceTx(options.actor.space, async (tx) => {
          await tx.query(
            `UPDATE artifact_versions
             SET state = 'quarantined'
             WHERE workspace_id = $1 AND id = $2`,
            [options.actor.space, meta.id],
          );
          await tx.query(
            `INSERT INTO audit_events (id, workspace_id, actor_id, action, case_id, subject_id, outcome)
             VALUES ($1, $2, $3, 'artifact.quarantined', $4, $5, 'integrity_failure')`,
            [randomUUID(), options.actor.space, options.actor.id, options.caseId, meta.id],
          );
        })
        .catch(() => {});
    }
    throw err;
  }

  // Re-verify live credential AND current case access after I/O before releasing bytes (TM-002)
  await options.reverifyCredential();
  await options.db.withWorkspaceTx(options.actor.space, async (tx) => {
    await readAuthorizedCase(tx, options.actor, options.caseId);
  });

  return {
    filename: meta.filename,
    sha256: meta.sha256,
    bytes,
  };
}
