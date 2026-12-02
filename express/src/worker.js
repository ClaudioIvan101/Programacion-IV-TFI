import { composeWorker } from './workerComposition.js';

const { worker, pool, recoverNotifications } = await composeWorker(process.env);
let notifications;
let closing;
const sweeper = recoverNotifications && setInterval(() => {
  notifications ??= recoverNotifications(() => Boolean(closing)).catch(() => {
    console.error(JSON.stringify({ event: 'worker.notification_recovery_error' }));
  }).finally(() => { notifications = null; });
}, 2_000);

function shutdown(signal) {
  closing ??= (async () => {
    clearInterval(sweeper);
    process.stdin.pause?.();
    const timeout = setTimeout(() => {
      console.error(JSON.stringify({ event: 'worker.shutdown_timeout', signal }));
      process.exit(1);
    }, 12_000);
    try {
      const [metrics] = await Promise.all([worker.stop(), notifications]);
      await pool.end();
      if (process.env.WORKER_EMIT_METRICS_ON_EXIT === '1' && metrics) {
        console.log(JSON.stringify({ event: 'worker.metrics', signal, metrics }));
      }
    } catch {
      console.error(JSON.stringify({ event: 'worker.shutdown_error', signal }));
      process.exitCode = 1;
    } finally {
      clearTimeout(timeout);
    }
  })();
  return closing;
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown(signal));
if (process.env.WORKER_SHUTDOWN_ON_STDIN_END === '1') {
  process.stdin.resume();
  process.stdin.once('end', () => void shutdown('STDIN_END'));
}

worker.start();
console.log(JSON.stringify({ event: 'worker.ready', workerId: worker.workerId, concurrency: worker.concurrency }));
