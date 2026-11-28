import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface QueryResultRow {
  [column: string]: any;
}

export interface DbQueryResult<R extends QueryResultRow = any> {
  rows: R[];
  rowCount: number;
}

export interface DbTx {
  query<R extends QueryResultRow = any>(
    sql: string,
    params?: unknown[],
  ): Promise<DbQueryResult<R>>;
}

export interface DbClient {
  readonly kind: 'postgres' | 'pglite';
  query<R extends QueryResultRow = any>(
    sql: string,
    params?: unknown[],
  ): Promise<DbQueryResult<R>>;
  execMulti(sql: string): Promise<void>;
  /**
   * Executes a system/auth transaction (not bound to a single tenant role).
   */
  withSystemTx<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
  /**
   * Executes an isolated tenant transaction using non-superuser `relaydesk_app`
   * and transaction-local `app.workspace_id` so PostgreSQL RLS fails closed.
   */
  withWorkspaceTx<T>(
    workspaceId: string,
    fn: (tx: DbTx) => Promise<T>,
  ): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export async function createDbClient(options: {
  databaseUrl?: string;
  dataDir: string;
  inMemory?: boolean;
}): Promise<DbClient> {
  if (options.databaseUrl) {
    const pool = new pg.Pool({
      connectionString: options.databaseUrl,
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });

    return {
      kind: 'postgres',
      async query<R extends QueryResultRow = any>(
        sql: string,
        params: unknown[] = [],
      ): Promise<DbQueryResult<R>> {
        const res = await pool.query<R>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
      },
      async execMulti(sql: string): Promise<void> {
        const client = await pool.connect();
        try {
          await client.query(sql);
        } finally {
          client.release();
        }
      },
      async withSystemTx<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('app.workspace_id', '', true)");
          const tx: DbTx = {
            async query<R extends QueryResultRow = any>(
              sql: string,
              params: unknown[] = [],
            ) {
              const res = await client.query<R>(sql, params);
              return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
            },
          };
          const out = await fn(tx);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async withWorkspaceTx<T>(
        workspaceId: string,
        fn: (tx: DbTx) => Promise<T>,
      ): Promise<T> {
        if (!workspaceId) {
          throw new Error('withWorkspaceTx requires a non-empty workspaceId');
        }
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE relaydesk_app');
          await client.query(
            "SELECT set_config('app.workspace_id', $1, true)",
            [workspaceId],
          );
          const tx: DbTx = {
            async query<R extends QueryResultRow = any>(
              sql: string,
              params: unknown[] = [],
            ) {
              const res = await client.query<R>(sql, params);
              return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
            },
          };
          const out = await fn(tx);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async ping(): Promise<boolean> {
        const res = await pool.query('SELECT 1 AS ok');
        return res.rows[0]?.ok === 1;
      },
      async close(): Promise<void> {
        await pool.end();
      },
    };
  }

  // Embedded PostgreSQL 16+ via PGlite for zero-config local dev & sandboxed tests
  let pgDir: string | undefined;
  if (!options.inMemory) {
    pgDir = join(options.dataDir, 'pgdata');
    await mkdir(pgDir, { recursive: true, mode: 0o700 });
  }
  const pglite = await PGlite.create({
    dataDir: pgDir,
    extensions: { pg_trgm },
  });

  // Serialize transactions over the single-connection embedded Postgres instance
  let txChain = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = txChain.then(work, work);
    txChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    kind: 'pglite',
    async query<R extends QueryResultRow = any>(
      sql: string,
      params: unknown[] = [],
    ): Promise<DbQueryResult<R>> {
      return serialize(async () => {
        const res = await pglite.query<R>(sql, params);
        return {
          rows: res.rows,
          rowCount: res.rows.length || res.affectedRows || 0,
        };
      });
    },
    async execMulti(sql: string): Promise<void> {
      await serialize(async () => {
        await pglite.exec(sql);
      });
    },
    async withSystemTx<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
      return serialize(async () => {
        await pglite.exec('BEGIN');
        try {
          await pglite.query(
            "SELECT set_config('app.workspace_id', '', true)",
          );
          const tx: DbTx = {
            async query<R extends QueryResultRow = any>(
              sql: string,
              params: unknown[] = [],
            ) {
              const res = await pglite.query<R>(sql, params);
              return {
                rows: res.rows,
                rowCount: res.rows.length || res.affectedRows || 0,
              };
            },
          };
          const out = await fn(tx);
          await pglite.exec('COMMIT');
          return out;
        } catch (err) {
          await pglite.exec('ROLLBACK').catch(() => {});
          throw err;
        }
      });
    },
    async withWorkspaceTx<T>(
      workspaceId: string,
      fn: (tx: DbTx) => Promise<T>,
    ): Promise<T> {
      if (!workspaceId) {
        throw new Error('withWorkspaceTx requires a non-empty workspaceId');
      }
      return serialize(async () => {
        await pglite.exec('BEGIN');
        try {
          await pglite.exec('SET LOCAL ROLE relaydesk_app');
          await pglite.query(
            "SELECT set_config('app.workspace_id', $1, true)",
            [workspaceId],
          );
          const tx: DbTx = {
            async query<R extends QueryResultRow = any>(
              sql: string,
              params: unknown[] = [],
            ) {
              const res = await pglite.query<R>(sql, params);
              return {
                rows: res.rows,
                rowCount: res.rows.length || res.affectedRows || 0,
              };
            },
          };
          const out = await fn(tx);
          await pglite.exec('COMMIT');
          return out;
        } catch (err) {
          await pglite.exec('ROLLBACK').catch(() => {});
          throw err;
        }
      });
    },
    async ping(): Promise<boolean> {
      const res = await serialize(async () =>
        pglite.query<{ ok: number }>('SELECT 1 AS ok'),
      );
      return res.rows[0]?.ok === 1;
    },
    async close(): Promise<void> {
      await serialize(async () => {
        await pglite.close();
      });
    },
  };
}
