import { createApp as createRealApp } from '../../src/app.js';

// Explicit authenticated fixtures for older HTTP behavior/concurrency tests.
// Security tests use the real factory and exercise missing/invalid credentials.
export const authenticateAdmin = async (header) => header === 'Bearer fixture-admin'
  ? { id: '11111111-1111-4111-8111-111111111111', role: 'administrador', status: 'active' }
  : null;
export function createApp(options) {
  return createRealApp({ authenticate: options?.users?.authenticate ?? options?.leads?.authenticate ?? options?.capture?.authenticate ?? options?.qualification?.authenticate ?? authenticateAdmin, ...options });
}
export function fetch(url, options = {}) {
  const headers = new Headers(options.headers);
  if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer fixture-admin');
  return globalThis.fetch(url, { ...options, headers });
}
