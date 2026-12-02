import { createPostgresPool } from '../src/infra/postgres.js';
import { hashPassword } from '../src/infra/passwordHasher.js';

// Solo para bases descartables de demostración; jamás modifica cuentas existentes.
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_DEMO_SEED !== 'yes' || !/^(?:test_)|(?:_test)$/.test(process.env.PGDATABASE ?? '')) {
  throw new Error('Seed requiere NODE_ENV=test y ALLOW_DEMO_SEED=yes en una base de prueba.');
}
const pool = createPostgresPool();
try {
  for (const [name, email, role] of [
    ['Administradora Demo', 'admin@example.invalid', 'administrador'],
    ['Supervisor Demo', 'supervisor@example.invalid', 'supervisor'],
    ['Vendedora Demo', 'vendedor@example.invalid', 'vendedor'],
  ]) {
    const passwordHash = await hashPassword('Demo-Inmobiliaria-2026!');
    await pool.query('INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) ON CONFLICT (lower(email)) DO NOTHING', [name, email, passwordHash, role]);
  }
  await pool.query(`INSERT INTO campaigns (id, name, objective, status)
    VALUES ($1, $2, $3, 'active') ON CONFLICT (id) DO NOTHING`,
  ['3bd11f3c-1dea-4f99-84b9-04826a6a1211', 'Campaña demo', 'Captar interesados de prueba']);
  console.log('Seed finalizado; los registros existentes no se modificaron.');
} finally {
  await pool.end();
}
