import { AsyncLocalStorage } from 'node:async_hooks';

const currentTransaction = new AsyncLocalStorage();

export function transactionalDatabase(pool) {
  const db = {
    connect: () => pool.connect(),
    query(...args) {
      const current = currentTransaction.getStore();
      return (current?.db === db ? current.client : pool).query(...args);
    },
  };
  return db;
}

// Configure a short, request-scoped transaction only for wholly local operations.
export function withDatabaseTransaction(db, execute) {
  return inTransaction(db, client => currentTransaction.run({ db, client }, execute));
}

export async function inTransaction(pool, execute) {
  const current = currentTransaction.getStore();
  if (current?.db === pool) return execute(current.client);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const output = await execute(client);
    await client.query('COMMIT');
    return output;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard || undefined);
  }
}
