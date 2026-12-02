import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createPostgresPool } from '../../src/infra/postgres.js';
import { createPostgresConversationTurnRepository } from '../../src/infra/conversationTurnRepository.js';
import { createPostgresAssignmentRepository } from '../../src/infra/assignmentRepository.js';
import { createPostgresIdempotencyStore } from '../../src/infra/idempotencyStore.js';
import { createPostgresRequalificationQueueRepository } from '../../src/infra/requalificationQueueRepository.js';

const hasPgEnv = Boolean(
  process.env.PGHOST && process.env.PGPORT && process.env.PGDATABASE && process.env.PGUSER && process.env.PGPASSWORD,
);

test('PostgreSQL (Bloque 6): 50 turnos concurrentes sobre la misma conversación guardan 1 solo turno', {
  skip: !hasPgEnv,
  timeout: 30_000,
}, async (t) => {
  const pool = createPostgresPool();
  const schema = `conc_turn_${randomUUID().replaceAll('-', '')}`;
  const db = {
    async connect() {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${schema}"`);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(...args) {
      const client = await db.connect();
      try { return await client.query(...args); } finally { client.release(); }
    },
  };
  t.after(async () => {
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await pool.end(); }
  });

  await pool.query(`CREATE SCHEMA "${schema}"`);
  const dir = new URL('../../database/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.query((await readFile(new URL(file, dir), 'utf8')).split('-- Down Migration')[0]);
  }

  const leadId = (await db.query("INSERT INTO leads (name) VALUES ('Lead 50') RETURNING id")).rows[0].id;
  const conversationId = (await db.query('INSERT INTO conversations (lead_id) VALUES ($1) RETURNING id', [leadId])).rows[0].id;

  const repo = createPostgresConversationTurnRepository(db);
  const initial = await repo.loadTurn(conversationId);
  assert.ok(initial);

  const results = await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      repo.saveTurn({
        conversationId,
        version: initial.version,
        leadContent: `Mensaje ${index}`,
        assistantContent: `Respuesta ${index}`,
        context: { contacto: null, necesidades: `N${index}`, presupuesto: null, urgencia: null },
        turnAt: new Date(),
        turnResult: { assistantMessage: `Respuesta ${index}` },
      })),
  );

  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results.filter((r) => r === null).length, 49);
  const { rows: msgs } = await db.query('SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at', [conversationId]);
  assert.equal(msgs.length, 2);
});

test('PostgreSQL (Bloque 6): 50 asignaciones concurrentes sobre el mismo lead crean 1 sola asignación', {
  skip: !hasPgEnv,
  timeout: 30_000,
}, async (t) => {
  const pool = createPostgresPool();
  const schema = `conc_assign_${randomUUID().replaceAll('-', '')}`;
  const db = {
    async connect() {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${schema}"`);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(...args) {
      const client = await db.connect();
      try { return await client.query(...args); } finally { client.release(); }
    },
  };
  t.after(async () => {
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await pool.end(); }
  });

  await pool.query(`CREATE SCHEMA "${schema}"`);
  const dir = new URL('../../database/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.query((await readFile(new URL(file, dir), 'utf8')).split('-- Down Migration')[0]);
  }

  const admin = (await db.query("INSERT INTO users (name, email, password_hash, role) VALUES ('Admin', 'admin@example.invalid', 'h', 'administrador') RETURNING id")).rows[0].id;
  const sellers = [];
  for (let i = 0; i < 50; i += 1) {
    sellers.push((await db.query("INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'h', 'vendedor') RETURNING id", [`V${i}`, `v${i}@example.invalid`])).rows[0].id);
  }
  const lead = (await db.query("INSERT INTO leads (name) VALUES ('Lead') RETURNING id")).rows[0].id;
  const version = (await db.query("INSERT INTO lead_scoring_rule_sets (threshold, rules) VALUES (10, '[{}]') RETURNING version")).rows[0].version;
  await db.query("INSERT INTO lead_qualifications (lead_id, rule_set_version, decision, score, breakdown) VALUES ($1, $2, 'qualified', 10, '[]')", [lead, version]);

  const repo = createPostgresAssignmentRepository(db);
  const attempts = await Promise.all(sellers.map((sellerId) => repo.assign({ leadId: lead, sellerId, assignedBy: admin })));

  assert.equal(attempts.filter((a) => a.kind === 'created').length, 1);
  assert.equal(attempts.filter((a) => a.kind === 'existing').length, 49);
  const { rows: countRows } = await db.query('SELECT count(*)::int AS total FROM lead_assignments WHERE lead_id = $1', [lead]);
  assert.equal(countRows[0].total, 1);
});

test('PostgreSQL (Bloque 6): 50 solicitudes concurrentes con misma Idempotency-Key adquieren la clave 1 sola vez', {
  skip: !hasPgEnv,
  timeout: 30_000,
}, async (t) => {
  const pool = createPostgresPool();
  const schema = `conc_idem_${randomUUID().replaceAll('-', '')}`;
  const db = {
    async connect() {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${schema}"`);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(...args) {
      const client = await db.connect();
      try { return await client.query(...args); } finally { client.release(); }
    },
  };
  t.after(async () => {
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await pool.end(); }
  });

  await pool.query(`CREATE SCHEMA "${schema}"`);
  const dir = new URL('../../database/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.query((await readFile(new URL(file, dir), 'utf8')).split('-- Down Migration')[0]);
  }

  const store = createPostgresIdempotencyStore(db);
  const key = randomUUID();
  const params = { scope: 'POST:/campaigns', actorScope: 'public', key, requestHash: 'hash-50' };

  let executions = 0;
  const results = await Promise.all(
    Array.from({ length: 50 }, async () => {
      const lock = await store.begin(params);
      if (lock.kind === 'acquired') {
        executions += 1;
        await store.complete({ ...params, status: 201, body: { id: 'camp-1' } });
        return { kind: 'created', status: 201, body: { id: 'camp-1' } };
      }
      return lock;
    }),
  );

  assert.equal(executions, 1);
  assert.equal(results.filter((r) => r.kind === 'created').length, 1);
  assert.equal(results.filter((r) => r.kind === 'replay' && r.status === 201).length, 49);
});

test('PostgreSQL (Bloque 7): consumidores concurrentes cierran el trabajo en completed sin quedar en running', {
  skip: !hasPgEnv,
  timeout: 30_000,
}, async (t) => {
  const pool = createPostgresPool();
  const schema = `conc_queue_${randomUUID().replaceAll('-', '')}`;
  const db = {
    async connect() {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${schema}"`);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(...args) {
      const client = await db.connect();
      try { return await client.query(...args); } finally { client.release(); }
    },
  };
  t.after(async () => {
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await pool.end(); }
  });

  await pool.query(`CREATE SCHEMA "${schema}"`);
  const dir = new URL('../../database/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.query((await readFile(new URL(file, dir), 'utf8')).split('-- Down Migration')[0]);
  }

  const campaignId = (await db.query("INSERT INTO campaigns (name, objective) VALUES ('C', 'Queue') RETURNING id")).rows[0].id;
  await db.query('INSERT INTO campaign_channels (campaign_id, channel) VALUES ($1, $2)', [campaignId, 'form']);
  const formId = (await db.query('INSERT INTO forms (name, campaign_id) VALUES ($1, $2) RETURNING id', ['F-1', campaignId])).rows[0].id;
  for (let i = 0; i < 10; i += 1) {
    await db.query(
      'INSERT INTO leads (name, campaign_id, channel, form_id, budget_amount, budget_currency) VALUES ($1, $2, $3, $4, 100000, $5)',
      [`Lead-${i}`, campaignId, 'form', formId, 'USD'],
    );
  }
  const { rows: [rule] } = await db.query(
    `INSERT INTO lead_scoring_rule_sets (threshold, discard_threshold, rules, name, status)
     VALUES (1, 0, $1::jsonb, 'Regla cola', 'active') RETURNING version`,
    [JSON.stringify([{ type: 'minimumBudget', minimumAmount: 50000, currency: 'USD', points: 2 }])],
  );

  const repo = createPostgresRequalificationQueueRepository(db);
  for (let round = 0; round < 3; round += 1) {
    const job = await repo.enqueueJob({ ruleSetVersion: rule.version });
    const claims = [];
    for (;;) {
      const task = await repo.claimNextTask({ workerId: `worker-${claims.length % 4}`, leaseMs: 30_000 });
      if (!task) break;
      claims.push(task);
    }
    assert.equal(claims.length, 10);
    await Promise.all(claims.map((task, idx) => repo.completeTaskWithQualification({
      taskId: task.id,
      jobId: task.jobId,
      leadId: task.leadId,
      ruleSetVersion: task.ruleSetVersion,
      operationId: task.operationId,
      leaseOwner: `worker-${idx % 4}`,
    }, () => ({ decision: 'qualified', score: 2, breakdown: [] }))));

    const finished = await repo.getJob(job.id);
    assert.equal(finished.status, 'completed');
    assert.deepEqual(finished.progress, { pending: 0, processing: 0, completed: 10, failed: 0 });
  }
});
