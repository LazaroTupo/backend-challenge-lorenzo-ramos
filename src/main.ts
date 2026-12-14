import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool, waitForDatabase } from './db.js';
import { startWorkers } from './workers.js';

const app = await buildApp({ logLevel: config.logLevel });

await waitForDatabase();
await migrate();

// Un solo proceso: la API y los workers (envíos al proveedor, cuarentenas, cierre de
// vigencia). Todo el estado vive en PostgreSQL, así que un reinicio retoma lo pendiente.
const stopWorkers = startWorkers(config, app.log);
await app.listen({ host: '0.0.0.0', port: config.port });
app.log.info(
  {
    providerUrl: config.providerUrl,
    quarantineSeconds: config.quarantineSeconds,
    providerMaxRps: config.providerMaxRps,
  },
  'svc-cupos ready',
);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await stopWorkers();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
