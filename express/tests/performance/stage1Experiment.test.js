import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scoreLead, validateRuleSet } from '../../src/domain/leads/qualifyLead.js';
import { parseSecurityConfig } from '../../src/config/security.js';
import {
  createExperiment, validateExperiment, assertIsolatedDestination, protocol,
} from '../../scripts/performance/stage1-experiment.js';

test('stage 1 generates reproducible, immutable and diverse synthetic snapshots', () => {
  const first = createExperiment();
  const second = createExperiment();
  assert.deepEqual(first, second);
  assert.equal(first.leads.length, 2000);
  assert.equal(new Set(first.leads.map((lead) => lead.id)).size, 2000);
  assert.deepEqual(Object.values(first.manifest.cases), Array(8).fill(250));
  assert.equal(Object.keys(first.manifest.decisions).length, 4);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.leads[0].facts.customChecks));
  assert.throws(() => { first.leads[0].facts.needs = 'changed'; }, TypeError);
  const changed = createExperiment({ seed: protocol.seed + 1 });
  assert.notEqual(first.manifest.datasetSha256, changed.manifest.datasetSha256);
  assert.deepEqual(first.manifest.cases, changed.manifest.cases);
});

test('all 2000 manually expected outcomes agree with existing domain scoring', () => {
  const experiment = createExperiment();
  assert.deepEqual(validateRuleSet(experiment.ruleSet.definition), experiment.ruleSet.definition);
  for (const lead of experiment.leads) {
    const actual = scoreLead(lead.facts, experiment.ruleSet.definition);
    assert.equal(actual.decision, lead.expected.decision, lead.caseId);
    assert.equal(actual.score, lead.expected.score, lead.caseId);
    assert.match(lead.id, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    assert.match(lead.facts.email, /@example\.invalid$/);
    assert.match(lead.facts.phone, /^\+999000\d{6}$/);
    assert.equal(lead.facts.name.length > 0, true);
    assert.equal(typeof lead.facts.customChecks['visit ready'], 'boolean');
  }
  assert.deepEqual(validateExperiment(experiment), experiment.manifest);
});

test('manifest validation rejects altered snapshots, outcomes and missing records', () => {
  for (const mutate of [
    (value) => { value.leads[0].facts.budgetAmount += 1; },
    (value) => { value.leads[0].expected.score = 999; },
    (value) => { value.leads.pop(); },
    (value) => { value.leads[0].id = value.leads[1].id; },
  ]) {
    const changed = structuredClone(createExperiment());
    mutate(changed);
    assert.throws(() => validateExperiment(changed));
  }
  assert.throws(() => createExperiment({ seed: NaN }));
  assert.throws(() => createExperiment({ count: 1999 }));
});

test('frozen protocol distinguishes live traffic, batch completion and future metrics', () => {
  assert.equal(protocol.traffic.turnsPerSecond, 0.5);
  assert.equal(protocol.traffic.conversations, 20);
  assert.equal(protocol.traffic.measurementSeconds, 60);
  assert.equal(protocol.traffic.repetitions, 3);
  const limits = parseSecurityConfig();
  assert.ok(protocol.traffic.turnsPerSecond * limits.windowMs / 1000 <= limits.aiLimit);
  const repetitionSeconds = protocol.traffic.warmupSeconds + protocol.traffic.measurementSeconds;
  assert.ok(Math.ceil(limits.windowMs / 1000 / repetitionSeconds) <= limits.loginLimit);
  assert.equal(protocol.provider.mode, 'controlled');
  assert.equal(protocol.provider.paidCalls, 0);
  assert.equal(protocol.acceptance.maxChatP95Ratio, 1.2);
  assert.deepEqual(protocol.metrics.map((group) => group.component), ['chat', 'batch', 'api-worker', 'postgres', 'gateway']);
  assert.deepEqual(protocol.scenarios, ['baseline', 'naive', 'queued', 'queued-faults']);
});

test('future database guard requires the reserved local database and owned schema', () => {
  assert.doesNotThrow(() => assertIsolatedDestination(protocol.destination));
  for (const changes of [
    { database: 'leadqual' }, { database: 'postgres' }, { host: 'production.example' },
    { schema: 'public' }, { owner: 'another-experiment' }, { schema: 'block7_other;DROP SCHEMA public' },
  ]) {
    assert.throws(() => assertIsolatedDestination({ ...protocol.destination, ...changes }));
  }
});

test('CLI validates and prints a compact manifest without database or provider access', () => {
  const path = new URL('../../scripts/performance/stage1-experiment.js', import.meta.url);
  const run = (mode = '--manifest') => JSON.parse(execFileSync(process.execPath, [fileURLToPath(path), mode], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, DATABASE_URL: 'not-a-database', OPENAI_API_KEY: '' },
  }));
  assert.deepEqual(run(), run());
  const fixture = run('--fixture');
  assert.equal(fixture.leads.length, 2000);
  assert.deepEqual(validateExperiment(fixture), fixture.manifest);
});
