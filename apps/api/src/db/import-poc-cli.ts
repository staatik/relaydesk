import { resolve } from 'node:path';
import { loadConfig } from '../config.js';
import { createDbClient } from './client.js';
import { runMigrations } from './migrate.js';
import { importPocSqlite } from './import-poc.js';

const sqlitePath = process.argv[2]
  ? resolve(process.argv[2])
  : resolve('demo/.local/workspaces.sqlite');

const config = loadConfig();
const db = await createDbClient({
  databaseUrl: config.databaseUrl,
  dataDir: config.dataDir,
});
try {
  await runMigrations(db);
  const report = await importPocSqlite(db, sqlitePath);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.close();
}
