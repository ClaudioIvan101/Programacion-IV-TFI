import { createHash, randomBytes } from 'node:crypto';
import { inTransaction } from './transaction.js';

const digest = (token) => createHash('sha256').update(token).digest('hex');

export function createPublicConversationRepository(db, leads) {
  async function begin(createLead) {
    return inTransaction(db, async client => {
      const leadId = await createLead(client);
      if (!leadId) return null;
      const token = randomBytes(32).toString('base64url');
      const { rows: [conversation] } = await client.query(
        `INSERT INTO conversations (lead_id, public_token_hash, public_expires_at)
         VALUES ($1, $2, clock_timestamp() + interval '7 days')
         RETURNING id, public_expires_at AS "expiresAt"`,
        [leadId, digest(token)],
      );
      return { ...conversation, token };
    });
  }

  return {
    fromForm: (formId, contact) => begin(client => leads(client).createLeadFromForm(formId, contact, { returnId: true })),
    fromMessaging: ({ campaignId, name, email, phone, needs }) => begin(async client => {
      const { rows: [lead] } = await client.query(
        `INSERT INTO leads (name, email, phone, needs, campaign_id, channel)
         SELECT $2, $3, $4, $5, campaign_id, 'simulated_messaging' FROM campaign_channels
         WHERE campaign_id = $1 AND channel = 'simulated_messaging' RETURNING id`,
        [campaignId, name, email, phone, needs],
      );
      return lead?.id;
    }),
    async permits(id, token) {
      const { rowCount } = await db.query(
        `SELECT 1 FROM conversations c JOIN leads l ON l.id = c.lead_id
         WHERE c.id = $1 AND public_token_hash = $2 AND public_expires_at > clock_timestamp()
           AND l.status <> 'cerrado'`,
        [id, digest(token)],
      );
      return rowCount === 1;
    },
    async messages(id) {
      const { rows } = await db.query(
        `SELECT role, content FROM (
           SELECT id, role, content, created_at FROM messages WHERE conversation_id = $1
           ORDER BY created_at DESC, id DESC LIMIT 100
         ) recent ORDER BY created_at, id`,
        [id],
      );
      return rows;
    },
  };
}
