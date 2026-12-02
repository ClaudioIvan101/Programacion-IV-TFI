import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { scoreLead, InvalidRuleSetError } from './qualifyLead.js';

export const DEFAULT_WORKER_CONCURRENCY = 4;
export const DEFAULT_POLL_INTERVAL_MS = 50;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_RETRY_BACKOFF_MS = Object.freeze([250, 1000]);

const PERMANENT_CODES = new Set([
  'LEAD_NOT_FOUND',
  'RULE_SET_NOT_FOUND',
  'INVALID_QUALIFICATION_DATA',
  'INVALID_RULE_SET',
  '23514',
  '23502',
  '23503',
  '22P02',
]);

export function classifyTaskError(error) {
  const rawCode = typeof error?.code === 'string' ? error.code : null;
  if (error?.permanent === true || (rawCode && PERMANENT_CODES.has(rawCode)) || error instanceof InvalidRuleSetError) {
    const normalized = rawCode === '23514' ? 'INVALID_QUALIFICATION_DATA'
      : error instanceof InvalidRuleSetError ? 'INVALID_RULE_SET'
        : rawCode && PERMANENT_CODES.has(rawCode) ? rawCode
          : 'PERMANENT_FAILURE';
    return { transient: false, code: normalized };
  }
  const code = rawCode && /^[A-Z0-9_]{2,40}$/.test(rawCode) ? rawCode : 'TRANSIENT_FAILURE';
  return { transient: true, code };
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseWorkerConfig(env = process.env) {
  const parseBoundedInt = (name, fallback, min, max) => {
    if (env[name] === undefined || env[name] === '') return fallback;
    const parsed = Number(env[name]);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`Configuración inválida para ${name}`);
    }
    return parsed;
  };
  return {
    concurrency: parseBoundedInt('REQUALIFICATION_WORKER_CONCURRENCY', DEFAULT_WORKER_CONCURRENCY, 1, 32),
    pollIntervalMs: parseBoundedInt('REQUALIFICATION_WORKER_POLL_MS', DEFAULT_POLL_INTERVAL_MS, 5, 10_000),
    leaseMs: parseBoundedInt('REQUALIFICATION_WORKER_LEASE_MS', DEFAULT_LEASE_MS, 100, 600_000),
  };
}

export function createRequalificationWorker({
  queueRepository,
  workerId = `worker-${randomUUID()}`,
  concurrency = DEFAULT_WORKER_CONCURRENCY,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  leaseMs = DEFAULT_LEASE_MS,
  backoffMs = DEFAULT_RETRY_BACKOFF_MS,
  performanceMetrics,
  evaluate = scoreLead,
  executeTask,
  nowMs = () => performance.now(),
  onTaskError,
} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('La concurrencia del worker debe estar entre 1 y 32.');
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 5) {
    throw new Error('El intervalo de sondeo del worker es inválido.');
  }
  if (!Number.isInteger(leaseMs) || leaseMs < 50) {
    throw new Error('El tiempo de lease del worker es inválido.');
  }

  let running = false;
  let controller = null;
  let loopPromise = null;

  async function processOneTask(task) {
    if (task.recoveredAbandoned) {
      performanceMetrics?.recordWorkerOutcome('recovered');
    }
    if (task.readyAt && task.claimedAt) {
      const waitMs = Math.max(0, new Date(task.claimedAt).getTime() - new Date(task.readyAt).getTime());
      performanceMetrics?.recordDuration('queueWait', waitMs);
    }

    const started = nowMs();
    try {
      const completion = executeTask
        ? await executeTask(task, evaluate)
        : await queueRepository.completeTaskWithQualification({
          taskId: task.id,
          jobId: task.jobId,
          leadId: task.leadId,
          ruleSetVersion: task.ruleSetVersion,
          operationId: task.operationId,
          leaseOwner: workerId,
        }, evaluate);

      performanceMetrics?.recordDuration('taskDuration', Math.max(0, nowMs() - started));
      if (completion?.kind === 'stale_lease') {
        performanceMetrics?.recordWorkerOutcome('stale_lease');
      } else {
        performanceMetrics?.recordWorkerOutcome('completed');
      }
      return true;
    } catch (error) {
      performanceMetrics?.recordDuration('taskDuration', Math.max(0, nowMs() - started));
      const { transient, code } = classifyTaskError(error);
      onTaskError?.({ taskId: task.id, jobId: task.jobId, attempts: task.attempts, transient, code });

      if (transient && task.attempts < task.maxAttempts) {
        const delayMs = backoffMs[Math.min(Math.max(task.attempts - 1, 0), backoffMs.length - 1)];
        const retried = await queueRepository.retryTask({
          taskId: task.id,
          leaseOwner: workerId,
          delayMs,
          errorCode: code,
        });
        performanceMetrics?.recordWorkerOutcome(retried?.kind === 'stale_lease' ? 'stale_lease' : 'retried');
      } else {
        const failed = await queueRepository.failTask({
          taskId: task.id,
          jobId: task.jobId,
          leaseOwner: workerId,
          errorCode: code,
        });
        performanceMetrics?.recordWorkerOutcome(failed?.kind === 'stale_lease' ? 'stale_lease' : 'failed');
      }
      return true;
    }
  }

  async function stepConsumer(sweepAbandoned) {
    if (sweepAbandoned && queueRepository.expireAbandonedTasks) {
      await queueRepository.expireAbandonedTasks();
    }
    const task = await queueRepository.claimNextTask({ workerId, leaseMs });
    if (!task) return false;
    await processOneTask(task);
    return true;
  }

  async function runConsumer(slot) {
    while (running && !controller.signal.aborted) {
      try {
        const worked = await stepConsumer(slot === 0);
        if (!worked && running && !controller.signal.aborted) {
          await abortableSleep(pollIntervalMs, controller.signal);
        }
      } catch (error) {
        onTaskError?.({ consumerSlot: slot, code: classifyTaskError(error).code, transient: true });
        if (running && !controller.signal.aborted) {
          await abortableSleep(pollIntervalMs, controller.signal);
        }
      }
    }
  }

  return {
    workerId,
    concurrency,
    isRunning: () => running,
    start() {
      if (running) return loopPromise;
      running = true;
      controller = new AbortController();
      performanceMetrics?.start();
      const consumers = Array.from({ length: concurrency }, (_unused, slot) => runConsumer(slot));
      loopPromise = Promise.all(consumers);
      return loopPromise;
    },
    async stop() {
      if (!running) return performanceMetrics?.snapshot() ?? null;
      running = false;
      controller?.abort();
      await loopPromise;
      return performanceMetrics?.stop() ?? null;
    },
    async drainOnce() {
      let processed = 0;
      await Promise.all(Array.from({ length: concurrency }, async (_unused, slot) => {
        while (await stepConsumer(slot === 0)) {
          processed += 1;
        }
      }));
      return processed;
    },
  };
}
