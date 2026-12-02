import { spawnSync } from 'node:child_process';

if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_DEMO_SEED !== 'yes' || !/^(?:test_)|(?:_test)$/.test(process.env.PGDATABASE ?? '')) {
  throw new Error('Setup requiere NODE_ENV=test y ALLOW_DEMO_SEED=yes en una base de prueba.');
}
for (const args of [['node_modules/node-pg-migrate/bin/node-pg-migrate.js', 'up', '-m', 'database/migrations', '--no-verbose'], ['scripts/seed.js']]) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
