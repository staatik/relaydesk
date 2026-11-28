import { loadConfig } from './config.js';
import { createDbClient } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { MaintenanceWorker } from './jobs/worker.js';
import { buildServer } from './server.js';
import { createObjectStore } from './storage/object-store.js';

process.umask(0o077);

async function main() {
  const config = loadConfig();
  const db = await createDbClient({
    databaseUrl: config.databaseUrl,
    dataDir: config.dataDir,
  });
  await runMigrations(db);

  const objects = await createObjectStore({
    dataDir: config.dataDir,
    s3: config.s3,
  });

  const worker = new MaintenanceWorker(db, objects);
  worker.start(60_000);

  const app = await buildServer({ config, db, objects, worker });

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down Relaydesk gracefully');
    worker.stop();
    await app.close();
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const address = await app.listen({ port: config.port, host: config.host });
  console.log(`Relaydesk ${address} · DB:${db.kind} · Storage:${objects.name}`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
