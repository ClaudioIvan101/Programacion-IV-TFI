import { inTransaction } from './transaction.js';

const reviewColumns = `r.assistant_message_id AS id, r.conversation_id AS "conversationId",
  c.lead_id AS "leadId", l.name AS "leadName", r.created_at AS "createdAt"`;

export function createCommercialFollowUpRepository(db) {
  return {
    async pendingReviews() {
      const { rows } = await db.query(`SELECT ${reviewColumns}
        FROM conversation_reviews r JOIN conversations c ON c.id = r.conversation_id
        JOIN leads l ON l.id = c.lead_id
        WHERE r.resolved_at IS NULL ORDER BY r.created_at, r.assistant_message_id LIMIT 100`);
      return rows;
    },
    async resolveReview(id, actorId, resolution) {
      return inTransaction(db, async client => {
        const { rows: [conversation] } = await client.query(
          `SELECT c.id FROM conversations c JOIN conversation_reviews r ON r.conversation_id = c.id
           WHERE r.assistant_message_id = $1 FOR UPDATE OF c`, [id],
        );
        if (!conversation) return null;
        const { rows: [review] } = await client.query(
          `UPDATE conversation_reviews
           SET resolved_at = clock_timestamp(), resolved_by = $2, resolution = $3
           WHERE assistant_message_id = $1 AND resolved_at IS NULL
           RETURNING resolved_at AS "resolvedAt"`, [id, actorId, resolution],
        );
        if (!review) return { alreadyResolved: true };
        await client.query('UPDATE conversations SET context = context WHERE id = $1', [conversation.id]);
        await client.query(
          `INSERT INTO messages (conversation_id, role, content, created_at)
           VALUES ($1, 'assistant', $2, clock_timestamp())`, [conversation.id, resolution],
        );
        return review;
      });
    },
    async conversions({ from, to, campaignId }) {
      const { rows } = await db.query(`WITH cohort AS (
        SELECT l.id, l.campaign_id, c.name,
          EXISTS (SELECT 1 FROM conversations conv JOIN messages m ON m.conversation_id = conv.id
            WHERE conv.lead_id = l.id AND m.role = 'lead') AS conversed,
          EXISTS (SELECT 1 FROM lead_qualifications q WHERE q.lead_id = l.id AND q.decision = 'qualified') AS qualified,
          EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = l.id) AS assigned,
          EXISTS (SELECT 1 FROM lead_assignments a WHERE a.lead_id = l.id AND a.first_contact_at IS NOT NULL) AS contacted
        FROM leads l LEFT JOIN campaigns c ON c.id = l.campaign_id
        WHERE l.created_at >= ($1::date::timestamp AT TIME ZONE 'UTC')
          AND l.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'UTC')
          AND ($3::uuid IS NULL OR l.campaign_id = $3)
      ) SELECT campaign_id AS "campaignId", name AS "campaignName", count(*)::int AS captured,
          count(*) FILTER (WHERE conversed)::int AS conversed, count(*) FILTER (WHERE qualified)::int AS qualified,
          count(*) FILTER (WHERE assigned)::int AS assigned, count(*) FILTER (WHERE contacted)::int AS contacted
        FROM cohort GROUP BY campaign_id, name ORDER BY name, campaign_id`, [from, to, campaignId ?? null]);
      return rows.map(row => ({
        ...row,
        conversion: Object.fromEntries(['conversed', 'qualified', 'assigned', 'contacted'].map(stage => [stage, row[stage] / row.captured])),
      }));
    },
  };
}
