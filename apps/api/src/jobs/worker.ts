import { randomUUID } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import type { ObjectStore } from '../storage/object-store.js';

export interface MaintenanceSummary {
  sweptUploadReservations: number;
  purgedSessions: number;
  purgedInvites: number;
  purgedOidcStates: number;
  purgedReceipts: number;
  processedJobs: number;
}

/**
 * Durable background worker that sweeps abandoned upload reservations (reconciling
 * SQL state with blob storage), purges expired auth/receipt records, and executes
 * leased background jobs with bounded retry attempts.
 */
export class MaintenanceWorker {
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: DbClient,
    private readonly objects: ObjectStore,
  ) {}

  public start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runOnce().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async runOnce(): Promise<MaintenanceSummary> {
    if (this.running) {
      return {
        sweptUploadReservations: 0,
        purgedSessions: 0,
        purgedInvites: 0,
        purgedOidcStates: 0,
        purgedReceipts: 0,
        processedJobs: 0,
      };
    }
    this.running = true;
    try {
      // 1. Sweep abandoned upload reservations whose lease expired
      const expiredRes = await this.db.withSystemTx(async (tx) => {
        const rows = await tx.query<{
          workspace_id: string;
          id: string;
          object_key: string;
        }>(
          `UPDATE upload_reservations
           SET state = 'aborted', finalized_at = NOW()
           WHERE id IN (
             SELECT id FROM upload_reservations
             WHERE state = 'reserved' AND lease_expires_at <= NOW()
             LIMIT 100
             FOR UPDATE SKIP LOCKED
           )
           RETURNING workspace_id, id, object_key`,
        );
        return rows.rows;
      });

      for (const item of expiredRes) {
        await this.objects.remove(item.object_key);
      }

      // 2. Purge expired auth & idempotency state
      const counts = await this.db.withSystemTx(async (tx) => {
        const s = await tx.query(
          `DELETE FROM sessions
           WHERE expires_at <= NOW()
              OR (revoked_at IS NOT NULL AND revoked_at <= NOW() - INTERVAL '1 day')`,
        );
        const i = await tx.query(
          `DELETE FROM invites
           WHERE expires_at <= NOW() - INTERVAL '1 day'`,
        );
        const o = await tx.query(
          `DELETE FROM oidc_states WHERE expires_at <= NOW()`,
        );
        const r = await tx.query(
          `DELETE FROM command_receipts WHERE expires_at <= NOW()`,
        );
        return {
          purgedSessions: s.rowCount,
          purgedInvites: i.rowCount,
          purgedOidcStates: o.rowCount,
          purgedReceipts: r.rowCount,
        };
      });

      // 3. Process leased durable jobs
      let processedJobs = 0;
      for (let step = 0; step < 25; step++) {
        const leased = await this.db.withSystemTx(async (tx) => {
          const r = await tx.query<{
            id: string;
            kind: string;
            payload: Record<string, unknown>;
            attempts: number;
            max_attempts: number;
          }>(
            `UPDATE jobs
             SET state = 'leased',
                 leased_by = $1,
                 lease_expires_at = NOW() + INTERVAL '2 minutes',
                 attempts = attempts + 1,
                 updated_at = NOW()
             WHERE id = (
               SELECT id FROM jobs
               WHERE (state = 'queued' AND available_at <= NOW())
                  OR (state = 'leased' AND lease_expires_at <= NOW())
               ORDER BY available_at ASC
               LIMIT 1
               FOR UPDATE SKIP LOCKED
             )
             RETURNING id, kind, payload, attempts, max_attempts`,
            [this.workerId],
          );
          return r.rows[0] || null;
        });

        if (!leased) break;

        try {
          if (
            leased.kind === 'blob.remove' &&
            typeof leased.payload?.objectKey === 'string'
          ) {
            await this.objects.remove(leased.payload.objectKey);
          }
          await this.db.query(
            `UPDATE jobs
             SET state = 'done', leased_by = NULL, lease_expires_at = NULL, updated_at = NOW()
             WHERE id = $1`,
            [leased.id],
          );
          processedJobs++;
        } catch (err: any) {
          const terminal = leased.attempts >= leased.max_attempts;
          const backoffSeconds = Math.min(300, 2 ** leased.attempts * 5);
          await this.db.query(
            `UPDATE jobs
             SET state = $2,
                 leased_by = NULL,
                 lease_expires_at = NULL,
                 available_at = NOW() + ($3::text || ' seconds')::interval,
                 last_error = $4,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              leased.id,
              terminal ? 'failed' : 'queued',
              String(backoffSeconds),
              String(err?.message || 'Job execution failed').slice(0, 500),
            ],
          );
        }
      }

      return {
        sweptUploadReservations: expiredRes.length,
        ...counts,
        processedJobs,
      };
    } finally {
      this.running = false;
    }
  }
}
