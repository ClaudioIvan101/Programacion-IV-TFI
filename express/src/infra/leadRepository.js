import { LeadRegistrationConflictError } from '../domain/leads/createLead.js';

const leadColumns = `id, name, email, phone, campaign_id AS "campaignId", channel,
  form_id AS "formId", needs, zone, financing, custom_checks AS "customChecks",
  budget_amount::double precision AS "budgetAmount",
  budget_currency AS "budgetCurrency", urgency, status, created_at AS "createdAt"`;
const conversationColumns = 'c.id, c.lead_id AS "leadId", c.created_at AS "createdAt"';
const messageColumns = 'm.id, m.conversation_id AS "conversationId", m.role, m.content, m.created_at AS "createdAt"';
const originForeignKeys = new Set([
  'leads_campaign_id_fkey', 'leads_form_id_fkey', 'leads_campaign_id_channel_fkey',
]);

export function createPostgresLeadRepository(db) {
  return {
    async canAccessLead(leadId, actor) {
      if (!actor?.id) return false;
      return (await db.query('SELECT 1 FROM lead_assignments WHERE lead_id = $1 AND seller_id = $2 AND superseded_at IS NULL', [leadId, actor.id])).rows.length > 0;
    },
    async canAccessConversation(conversationId, actor) {
      if (!actor?.id) return false;
      return (await db.query(`SELECT 1 FROM conversations c JOIN lead_assignments a ON a.lead_id = c.lead_id
        WHERE c.id = $1 AND a.seller_id = $2 AND a.superseded_at IS NULL`, [conversationId, actor.id])).rows.length > 0;
    },
    async createLeadFromForm(formId, { name, email, phone, needs }, { returnId = false } = {}) {
      // La campaña se obtiene del formulario en la misma operación que registra el contacto.
      const { rows, rowCount } = await db.query(
        `INSERT INTO leads (name, email, phone, needs, campaign_id, channel, form_id)
         SELECT $2, $3, $4, $5, f.campaign_id, 'form', f.id
         FROM forms f
         WHERE f.id = $1 AND (f.campaign_id IS NULL OR EXISTS (
           SELECT 1 FROM campaign_channels cc WHERE cc.campaign_id = f.campaign_id AND cc.channel = 'form'
         )) RETURNING id`,
        [formId, name, email, phone, needs],
      );
      return returnId ? rows[0]?.id ?? null : rowCount === 1;
    },
    // 1. Guarda un lead con los datos recibidos y devuelve el registro creado.
    async createLead({ name, email, phone, campaignId, channel, formId, needs, zone, financing, budgetAmount, budgetCurrency, urgency }, registrationId) {
      const fields = {
        name, email, phone, campaignId: campaignId?.toLowerCase(), channel, formId: formId?.toLowerCase(),
        needs, zone, financing, budgetAmount, budgetCurrency, urgency,
      };
      try {
        // Si se informan ambos IDs, comprobamos y bloqueamos el formulario durante el alta.
        // El INSERT conserva la campaña que envió el cliente, incluso cuando es null.
        const { rows: [created] } = await db.query({
          text: `INSERT INTO leads (name, email, phone, campaign_id, channel, form_id, needs, zone, financing, budget_amount, budget_currency, urgency, id)
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::uuid, gen_random_uuid())
           WHERE $4::uuid IS NULL OR $6::uuid IS NULL OR EXISTS (
             SELECT 1 FROM forms WHERE id = $6 AND campaign_id = $4 FOR SHARE
           )
           ON CONFLICT (id) DO NOTHING
           RETURNING ${leadColumns}`,
          values: [...Object.values(fields), registrationId],
          query_timeout: 10_000,
        });
        if (created || !registrationId) return created ?? null;

        // Una solicitud que perdió la respuesta puede recuperar el alta confirmada.
        const { rows: [registered] } = await db.query(
          `SELECT ${leadColumns} FROM leads WHERE id = $1`, [registrationId],
        );
        if (!registered) return null;
        if (Object.entries(fields).some(([field, value]) => registered[field] !== (value ?? null))) {
          throw new LeadRegistrationConflictError('La clave de registro ya fue usada con otros datos.');
        }
        return registered;
      } catch (error) {
        if (error.code === '23503' && originForeignKeys.has(error.constraint)) return null;
        throw error;
      }
    },
    // 2. Lista todos los leads en orden de creación.
    async listLeads(actor, { includeLatestQualification = false } = {}) {
      const sellerId = actor?.role === 'vendedor' ? actor.id : null;
      const latestQualification = includeLatestQualification ? `, (SELECT row_to_json(latest) FROM (
        SELECT q.decision, q.score, q.rule_set_version AS "ruleSetVersion"
        FROM lead_qualifications q WHERE q.lead_id = leads.id
        ORDER BY q.created_at DESC, q.id DESC LIMIT 1
      ) latest) AS "latestQualification"` : '';
      return (await db.query(`SELECT ${leadColumns}${latestQualification} FROM leads
        WHERE ${sellerId ? 'EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = leads.id AND a.seller_id = $1 AND a.superseded_at IS NULL)' : '$1::uuid IS NULL'}
        ORDER BY created_at, id`, [sellerId])).rows;
    },
    // 3. Busca un lead específico por su ID.
    async getLead(id, actor) {
      const sellerId = actor?.role === 'vendedor' ? actor.id : null;
      return (await db.query(`SELECT ${leadColumns} FROM leads WHERE id = $1
        AND ${sellerId ? 'EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = leads.id AND a.seller_id = $2 AND a.superseded_at IS NULL)' : '$2::uuid IS NULL'}`, [id, sellerId])).rows[0] ?? null;
    },
    // 4. Crea una conversación asociada al lead indicado por su ID.
    async createConversation(leadId) {
      try {
        const { rows } = await db.query(
          `INSERT INTO conversations AS c (lead_id) VALUES ($1) RETURNING ${conversationColumns}`,
          [leadId],
        );
        return rows[0];
      } catch (error) {
        if (error.code === '23503' && error.constraint === 'conversations_lead_id_fkey') return null;
        throw error;
      }
    },
    // 5. Lista las conversaciones del lead indicado por su ID.
    async listConversations(leadId, actor) {
      // El LEFT JOIN distingue un lead sin conversaciones de un lead inexistente.
      const { rows } = await db.query(
        `SELECT ${conversationColumns} FROM leads l
         LEFT JOIN conversations c ON c.lead_id = l.id
         WHERE l.id = $1 AND ${actor?.role === 'vendedor' ? 'EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = l.id AND a.seller_id = $2 AND a.superseded_at IS NULL)' : '$2::uuid IS NULL'} ORDER BY c.created_at, c.id`,
        [leadId, actor?.role === 'vendedor' ? actor.id : null],
      );
      if (rows.length === 0) return null;
      return rows[0].id === null ? [] : rows;
    },
    // 6. Busca una conversación específica por su ID.
    async getConversation(id, actor) {
      return (await db.query(`SELECT ${conversationColumns} FROM conversations c WHERE c.id = $1
        AND ${actor?.role === 'vendedor' ? 'EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = c.lead_id AND a.seller_id = $2 AND a.superseded_at IS NULL)' : '$2::uuid IS NULL'}`, [id, actor?.role === 'vendedor' ? actor.id : null])).rows[0] ?? null;
    },
    async getConversationContext(id) {
      return (await db.query('SELECT context FROM conversations WHERE id = $1', [id])).rows[0] ?? null;
    },
    // 7. Guarda el texto y el rol del mensaje en la conversación indicada.
    async createMessage(conversationId, { role, content }) {
      try {
        const { rows } = await db.query(
          `INSERT INTO messages AS m (conversation_id, role, content) VALUES ($1, $2, $3) RETURNING ${messageColumns}`,
          [conversationId, role, content],
        );
        return rows[0];
      } catch (error) {
        if (error.code === '23503' && error.constraint === 'messages_conversation_id_fkey') return null;
        throw error;
      }
    },
    // 8. Lista los mensajes de la conversación en orden de creación.
    async listMessages(conversationId, { includeTurnResult = false, actor } = {}) {
      const columns = includeTurnResult ? `${messageColumns}, m.turn_result AS "turnResult"` : messageColumns;
      // Usamos el ID para desempatar mensajes con la misma fecha de creación.
      const { rows } = await db.query(
        `SELECT ${columns} FROM conversations c
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE c.id = $1 AND ${actor?.role === 'vendedor' ? 'EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = c.lead_id AND a.seller_id = $2 AND a.superseded_at IS NULL)' : '$2::uuid IS NULL'} ORDER BY m.created_at, m.id`,
        [conversationId, actor?.role === 'vendedor' ? actor.id : null],
      );
      if (rows.length === 0) return null;
      return rows[0].id === null ? [] : rows;
    },
    // 9. Busca un mensaje por su ID dentro de la conversación indicada.
    async getMessage(conversationId, messageId, actor) {
      const { rows } = await db.query(
        `SELECT ${messageColumns} FROM messages m WHERE m.conversation_id = $1 AND m.id = $2
         AND ${actor?.role === 'vendedor' ? 'EXISTS (SELECT 1 FROM conversations c JOIN lead_assignments a ON a.lead_id = c.lead_id WHERE c.id = m.conversation_id AND a.seller_id = $3 AND a.superseded_at IS NULL)' : '$3::uuid IS NULL'}`,
        [conversationId, messageId, actor?.role === 'vendedor' ? actor.id : null],
      );
      return rows[0] ?? null;
    },
  };
}
