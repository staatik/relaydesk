import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DbClient } from './client.js';

const defaultMigrationsDir = resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../../../db/migrations',
);

export async function runMigrations(
  db: DbClient,
  migrationsDir: string = defaultMigrationsDir,
): Promise<string[]> {
  await db.execMulti(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const appliedRes = await db.query<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY version ASC',
  );
  const applied = new Set(appliedRes.rows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(join(migrationsDir, file), 'utf8');
    await db.execMulti(sql);
    await db.query(
      'INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
      [file],
    );
    newlyApplied.push(file);
  }

  return newlyApplied;
}
