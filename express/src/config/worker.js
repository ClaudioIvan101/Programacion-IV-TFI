import { DEFAULT_WORKER_CONCURRENCY, DEFAULT_POLL_INTERVAL_MS, DEFAULT_LEASE_MS } from '../services/requalificationWorker.js';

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
