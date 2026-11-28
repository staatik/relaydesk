import { loadConfig } from '../config.js';
import { createDbClient } from './client.js';
import { runMigrations } from './migrate.js';

const config = loadConfig();
const db = await createDbClient({
  databaseUrl: config.databaseUrl,
  dataDir: config.dataDir,
});
try {
  const applied = await runMigrations(db);
  console.log(JSON.stringify({ ok: true, applied }, null, 2));
} finally {
  await db.close();
}
