import type { ActorIdentity } from '@relaydesk/contracts';
import type { DbClient, DbTx } from '../db/client.js';
import { cleanText, fail } from '../errors.js';

export interface StoredReceipt {
  operation: string;
  caseId: number | null;
  resourceId: string;
  statusCode: number;
  responseMeta: Record<string, unknown>;
}

/**
 * Safe idempotency wrapper (mitigates TM-002):
 * - Stores only resource identifiers and safe metadata in `command_receipts` (30-day TTL).
 * - Never caches raw sensitive payloads.
 * - On replay with the same key + fingerprint, invokes `reproject(tx, receipt)` inside
 *   a fresh tenant transaction so current case grants, revocations, and live dispute
 *   projections are re-evaluated before returning any data.
 */
export async function executeIdempotent<T>(options: {
  db: DbClient;
  actor: ActorIdentity;
  idempotencyKey: string | undefined;
  fingerprint: string;
  operation: string;
  execute: (tx: DbTx) => Promise<{
    caseId?: number | null;
    resourceId: string;
    statusCode?: number;
    responseMeta?: Record<string, unknown>;
    result: T;
  }>;
  reproject: (tx: DbTx, receipt: StoredReceipt) => Promise<T>;
}): Promise<{ statusCode: number; body: T; replayed: boolean }> {
  const key = cleanText(options.idempotencyKey, 150, 'Idempotency-Key');

  return options.db.withWorkspaceTx(options.actor.space, async (tx) => {
    const existingRes = await tx.query<{
      fingerprint: string;
      operation: string;
      case_id: number | null;
      resource_id: string;
      status_code: number;
      response_meta: Record<string, unknown>;
    }>(
      `SELECT fingerprint, operation, case_id, resource_id, status_code, response_meta
       FROM command_receipts
       WHERE workspace_id = $1 AND actor_id = $2 AND request_key = $3
         AND expires_at > NOW()`,
      [options.actor.space, options.actor.id, key],
    );

    const existing = existingRes.rows[0];
    if (existing) {
      if (existing.fingerprint !== options.fingerprint) {
        fail(
          409,
          'This request ID already identifies a different operation.',
          'IDEMPOTENCY_CONFLICT',
        );
      }
      const projected = await options.reproject(tx, {
        operation: existing.operation,
        caseId: existing.case_id !== null ? Number(existing.case_id) : null,
        resourceId: existing.resource_id,
        statusCode: Number(existing.status_code),
        responseMeta: existing.response_meta || {},
      });
      return {
        statusCode: Number(existing.status_code),
        body: projected,
        replayed: true,
      };
    }

    const out = await options.execute(tx);
    const statusCode = out.statusCode ?? 200;
    const expiresAt = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000,
    ).toISOString();

    await tx.query(
      `INSERT INTO command_receipts (
         workspace_id, actor_id, request_key, fingerprint, operation,
         case_id, resource_id, status_code, response_meta, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        options.actor.space,
        options.actor.id,
        key,
        options.fingerprint,
        options.operation,
        out.caseId ?? null,
        out.resourceId,
        statusCode,
        JSON.stringify(out.responseMeta || {}),
        expiresAt,
      ],
    );

    return {
      statusCode,
      body: out.result,
      replayed: false,
    };
  });
}
