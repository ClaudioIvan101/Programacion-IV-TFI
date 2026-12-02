import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createPostgresPool } from '../../src/infra/postgres.js';
import { createPostgresCampaignRepository } from '../../src/infra/campaignRepository.js';
import { createPostgresUserRepository } from '../../src/infra/userRepository.js';
import { createPostgresCaptureRepository } from '../../src/infra/captureRepository.js';
import { createPostgresLeadRepository } from '../../src/infra/leadRepository.js';
import { createPostgresQualificationRepository } from '../../src/infra/qualificationRepository.js';
import { createPostgresAssignmentRepository } from '../../src/infra/assignmentRepository.js';
import { createPostgresConversationTurnRepository } from '../../src/infra/conversationTurnRepository.js';
import { createMemoryCommercialRepositories } from '../../src/infra/memoria/commercialRepositories.js';
import { DuplicateEmailError } from '../../src/domain/users/createUser.js';
import { DuplicateChannelError } from '../../src/domain/capture/errors.js';

const hasDatabase = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'].every((key) => process.env[key]);
test('contrato compartido de repositorios comerciales: memoria y PostgreSQL', { skip: !hasDatabase, timeout: 30000 }, async (t) => {
  const pool = createPostgresPool();
  const schema = `memory_contract_${randomUUID().replaceAll('-', '')}`;
  const db = {
    async connect() { const client = await pool.connect(); try { await client.query(`SET search_path TO "${schema}"`); return client; } catch (error) { client.release(true); throw error; } },
    async query(...args) { const client = await this.connect(); try { return await client.query(...args); } finally { client.release(); } },
  };
  t.after(async () => { try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); } });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const dir = new URL('../../database/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((item) => item.endsWith('.sql')).sort()) await db.query((await readFile(new URL(file, dir), 'utf8')).split('-- Down Migration')[0]);
  const pg = { campaignRepository: createPostgresCampaignRepository(db), userRepository: createPostgresUserRepository(db), captureRepository: createPostgresCaptureRepository(db), leadRepository: createPostgresLeadRepository(db), qualificationRepository: createPostgresQualificationRepository(db), assignmentRepository: createPostgresAssignmentRepository(db), conversationTurnRepository: createPostgresConversationTurnRepository(db) };
  for (const [label, stores] of [['memoria', createMemoryCommercialRepositories()], ['postgres', pg]]) {
    await t.test(label, async () => {
      const { campaignRepository: campaigns, userRepository: users, captureRepository: capture, leadRepository: leads, qualificationRepository: qualifications, assignmentRepository: assignments, conversationTurnRepository: turns } = stores;
      const campaign = await campaigns.create({ name: 'Campaña', objective: 'Venta', status: 'active', startDate: null, endDate: null });
      assert.equal((await campaigns.findById(campaign.id)).name, 'Campaña');
      assert.equal((await campaigns.findById(campaign.id.toUpperCase())).id, campaign.id);
      assert.equal(await campaigns.findById(randomUUID()), null);
      await capture.addCampaignChannel(campaign.id, 'form');
      await assert.rejects(capture.addCampaignChannel(campaign.id, 'form'), DuplicateChannelError);
      await assert.rejects(capture.addCampaignChannel(campaign.id, 'desconocido'), { code: '23514' });
      const form = await capture.createForm({ name: 'Formulario', campaignId: campaign.id });
      assert.deepEqual(await capture.listCampaignChannels(campaign.id), ['form']);
      assert.equal((await capture.listCampaignForms(campaign.id))[0].id, form.id);
      assert.equal(await capture.getFormById(randomUUID()), null);
      const admin = await users.create({ name: 'Admin', email: `${label}-admin@example.invalid`, passwordHash: 'hash', role: 'administrador' });
      await assert.rejects(users.create({ name: 'Otro', email: admin.email.toUpperCase(), passwordHash: 'hash', role: 'administrador' }), DuplicateEmailError);
      const seller = await users.create({ name: 'Vendedor', email: `${label}-seller@example.invalid`, passwordHash: 'hash', role: 'vendedor' });
      assert.equal((await users.findCredentialsByEmail(admin.email)).passwordHash, 'hash');
      for (const invalid of [
        { budgetCurrency: 'USD' },
        { budgetAmount: -1 },
        { budgetAmount: 5, budgetCurrency: 'EUR' },
        { formId: form.id, channel: 'simulated_messaging' },
        { channel: 'desconocido' },
        { name: '   ' },
      ]) await assert.rejects(leads.createLead(invalid), { code: '23514' });
      const zero = await leads.createLead({ budgetAmount: 0, budgetCurrency: 'USD' });
      assert.equal(zero.budgetAmount, 0);
      assert.equal(zero.budgetCurrency, 'USD');
      const lead = await leads.createLead({ name: 'Ana', email: 'ana@example.invalid', campaignId: campaign.id, channel: 'form', formId: form.id });
      assert.equal((await leads.getLead(lead.id)).campaignId, campaign.id);
      assert.equal((await leads.getLead(lead.id.toUpperCase())).id, lead.id);
      const conversation = await leads.createConversation(lead.id);
      await assert.rejects(leads.createMessage(conversation.id, { role: 'desconocido', content: 'Hola' }), { code: '23514' });
      assert.equal((await leads.listConversations(lead.id))[0].id, conversation.id);
      assert.equal((await leads.listConversations(lead.id.toUpperCase()))[0].id, conversation.id);
      const initial = await turns.loadTurn(conversation.id);
      await assert.rejects(turns.saveTurn({ conversationId: conversation.id, version: initial.version, leadContent: 'Hola', assistantContent: '', context: {}, turnAt: new Date(), turnResult: {} }), { code: '23514' });
      assert.equal((await leads.listMessages(conversation.id)).length, 0);
      assert.equal((await turns.loadTurn(conversation.id)).context, null);
      const saved = await turns.saveTurn({ conversationId: conversation.id, version: initial.version, leadContent: 'Hola', assistantContent: 'Buen día', context: {}, turnAt: new Date(), turnResult: {} });
      assert.equal(saved.leadMessage.role, 'lead');
      assert.equal((await leads.listMessages(conversation.id)).length, 2);
      assert.equal((await leads.listMessages(conversation.id.toUpperCase())).length, 2);
      assert.equal(await turns.saveTurn({ conversationId: conversation.id, version: initial.version, leadContent: 'Repetido', assistantContent: 'Repetido', context: {}, turnAt: new Date(), turnResult: {} }), null);
      const rule = await qualifications.createRuleSet({ threshold: 10, rules: [{ type: 'hasNeeds', points: 10 }] });
      await assert.rejects(qualifications.updateLead(lead.id, (facts) => ({ ...facts, budgetCurrency: 'USD' })), { code: '23514' });
      assert.equal((await leads.getLead(lead.id)).budgetCurrency, null);
      await assert.rejects(qualifications.recordQualification(lead.id, rule.version, () => ({ decision: 'pending', score: 0, breakdown: [] })), { code: '23514' });
      assert.deepEqual(await qualifications.listQualifications(lead.id), []);
      const result = await qualifications.recordQualification(lead.id, rule.version, () => ({ decision: 'qualified', score: 10, breakdown: [] }));
      assert.equal((await qualifications.listQualifications(lead.id))[0].id, result.id);
      const assignment = await assignments.assign({ leadId: lead.id, sellerId: seller.id, assignedBy: admin.id });
      assert.equal(assignment.kind, 'created');
      assert.equal((await assignments.assign({ leadId: lead.id, sellerId: seller.id, assignedBy: admin.id })).kind, 'existing');
      assert.equal((await leads.getLead(lead.id, { role: 'vendedor', id: randomUUID() })), null);
      assert.equal((await assignments.claim(assignment.row.id)).notificationStatus, 'sending');
      await assignments.settle(assignment.row.id, 'sent');
      assert.equal((await assignments.get(assignment.row.id)).notificationStatus, 'sent');
    });
  }
});
