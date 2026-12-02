import { createPostgresPool } from './infra/postgres.js';
import { createPerformanceMetrics } from './infra/performanceMetrics.js';
import { createPostgresRequalificationQueueRepository } from './infra/requalificationQueueRepository.js';
import { createRequalificationWorker, parseWorkerConfig } from './domain/leads/requalificationWorker.js';

const performanceMetrics = createPerformanceMetrics({
  enabled: process.env.PERFORMANCE_METRICS_ENABLED === '1',
});
const pool = createPostgresPool(process.env, { performanceMetrics });
const queueRepository = createPostgresRequalificationQueueRepository(pool);
const config = parseWorkerConfig(process.env);
const worker = createRequalificationWorker({
  queueRepository,
  ...config,
  performanceMetrics,
});

let closing;
async function shutdown(signal) {
  closing ??= (async () => {
    process.stdin.pause?.();
    const metrics = await worker.stop();
    await pool.end().catch(() => {
      console.error('No se pudo cerrar el pool del worker en PostgreSQL.');
      process.exitCode = 1;
    });
    if (process.env.WORKER_EMIT_METRICS_ON_EXIT === '1' && metrics) {
      console.log(JSON.stringify({ event: 'worker.metrics', signal, metrics }));
    }
  })();
  return closing;
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
if (process.env.WORKER_SHUTDOWN_ON_STDIN_END === '1') {
  process.stdin.resume();
  process.stdin.once('end', () => void shutdown('STDIN_END'));
}

worker.start();
console.log(JSON.stringify({ event: 'worker.ready', workerId: worker.workerId, concurrency: worker.concurrency }));
