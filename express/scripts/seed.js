import { createPostgresPool } from '../src/infra/postgres.js';
import { hashPassword } from '../src/infra/passwordHasher.js';
import { inTransaction } from '../src/infra/transaction.js';
import { scoreLead, validateRuleSet } from '../src/domain/leads/qualifyLead.js';

// Solo para bases descartables de demostración; jamás modifica registros existentes.
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_DEMO_SEED !== 'yes' || !/^(?:test_)|(?:_test)$/.test(process.env.PGDATABASE ?? '')) {
  throw new Error('Seed requiere NODE_ENV=test y ALLOW_DEMO_SEED=yes en una base de prueba.');
}

const DEMO_USERS = [
  ['Administradora Demo', 'admin@example.invalid', 'administrador'],
  ['Supervisor Demo', 'supervisor@example.invalid', 'supervisor'],
  ['Vendedora Demo', 'vendedor@example.invalid', 'vendedor'],
  ['Vendedor Norte Demo', 'vendedor.norte@example.invalid', 'vendedor'],
];

const CAMPAIGNS = [
  {
    id: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
    name: 'Campaña demo',
    objective: 'Captar interesados de prueba',
    status: 'active',
    channels: ['form', 'simulated_messaging'],
  },
  {
    id: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
    name: 'Lanzamiento Palermo',
    objective: 'Captar compradores de departamentos 2 y 3 ambientes en Palermo y alrededores',
    status: 'active',
    channels: ['form', 'simulated_messaging'],
  },
  {
    id: '3bd11f3c-1dea-4f99-84b9-04826a6a1213',
    name: 'Inversores Pozo Centro',
    objective: 'Captar inversores interesados en unidades en construcción',
    status: 'paused',
    channels: ['form'],
  },
];

const FORMS = [
  {
    id: 'a1000000-0000-4000-8000-000000000001',
    name: 'Formulario Consulta General',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
  },
  {
    id: 'a1000000-0000-4000-8000-000000000002',
    name: 'Landing Palermo 2 Ambientes',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
  },
  {
    id: 'a1000000-0000-4000-8000-000000000003',
    name: 'Contacto Inversores Pozo',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1213',
  },
];

const RULE_V1 = validateRuleSet({
  name: 'Estándar Residencial v1',
  status: 'archived',
  threshold: 60,
  discardThreshold: 35,
  rules: [
    { type: 'minimumBudget', currency: 'USD', minimumAmount: 90000, points: 35, partialEnabled: true, partialPoints: 15 },
    { type: 'hasNeeds', points: 15 },
    { type: 'hasUrgency', points: 15 },
    { type: 'dataCompleteness', fullPoints: 10, partialPoints: 5 },
  ],
});

const RULE_V2 = validateRuleSet({
  name: 'Estándar Residencial v2',
  status: 'active',
  threshold: 70,
  discardThreshold: 45,
  rules: [
    { type: 'minimumBudget', currency: 'USD', minimumAmount: 120000, points: 35, partialEnabled: true, partialPoints: 15 },
    {
      type: 'urgencyTiers',
      tiers: [
        { key: 'Inmediata (0-30 días)', label: 'Inmediato (< 30 días)', points: 25 },
        { key: '1 a 3 meses', label: '1 a 3 meses', points: 15 },
        { key: '3 a 6 meses', label: '3 a 6 meses', points: 8 },
        { key: 'Explorando opciones', label: 'Solo consulta (> 6 meses)', points: 0 },
      ],
    },
    { type: 'priorityZones', zones: ['Palermo', 'Belgrano', 'Recoleta', 'Puerto Madero', 'Nordelta', 'Núñez'], points: 15 },
    {
      type: 'financingTiers',
      tiers: [
        { key: 'Contado / Propios', label: 'Compra contado / Fondos propios', points: 15 },
        { key: 'Crédito aprobado', label: 'Crédito hipotecario pre-aprobado', points: 10 },
        { key: 'Alquiler', label: 'Alquiler / Financiación desarrollador', points: 5 },
        { key: 'Sin definir', label: 'Sin definir', points: 0 },
      ],
    },
    { type: 'dataCompleteness', fullPoints: 10, partialPoints: 5 },
  ],
});

const DEMO_LEADS = [
  {
    id: 'b1000000-0000-4000-8000-000000000001',
    name: 'Sofía Méndez',
    email: 'sofia.mendez@example.invalid',
    phone: '+54 11 4555-0101',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000001',
    needs: 'Departamento 2 ambientes luminoso',
    budgetAmount: null,
    budgetCurrency: null,
    urgency: null,
    zone: 'Palermo',
    financing: null,
    status: 'nuevo',
    hoursAgo: 6,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000001',
      leadText: 'Hola, vi el formulario y busco un 2 ambientes luminoso por Palermo.',
      assistantText: '¡Gracias por escribirnos, Sofía! ¿Con qué presupuesto aproximado y en qué plazo planeás concretar la búsqueda?',
      missingFields: ['presupuesto', 'urgencia'],
      nextQuestionKey: 'presupuesto',
    },
    qualify: false,
  },
  {
    id: 'b1000000-0000-4000-8000-000000000002',
    qualificationId: 'e1000000-0000-4000-8000-000000000002',
    name: 'Lucas Pereyra',
    email: 'lucas.pereyra@example.invalid',
    phone: '+54 11 4555-0102',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000002',
    needs: 'Compra de departamento 2 ambientes con balcón',
    budgetAmount: 145000,
    budgetCurrency: 'USD',
    urgency: 'Inmediata (0-30 días)',
    zone: 'Palermo',
    financing: 'Contado / Propios',
    status: 'calificado',
    hoursAgo: 18,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000002',
      leadText: 'Quiero comprar un departamento de 2 ambientes con balcón en Palermo. Mi presupuesto es de 145000 USD al contado para cerrar este mes.',
      assistantText: 'Perfecto, Lucas. Registré tu búsqueda de 2 ambientes en Palermo con presupuesto de 145.000 USD para este mes.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
  },
  {
    id: 'b1000000-0000-4000-8000-000000000003',
    qualificationId: 'e1000000-0000-4000-8000-000000000003',
    name: 'Valentina Rojas',
    email: 'valentina.rojas@example.invalid',
    phone: '+54 11 4555-0103',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
    channel: 'simulated_messaging',
    formId: null,
    needs: 'Compra de departamento 3 ambientes cerca de subte',
    budgetAmount: 130000,
    budgetCurrency: 'USD',
    urgency: '1 a 3 meses',
    zone: 'Belgrano',
    financing: 'Crédito aprobado',
    status: 'calificado',
    hoursAgo: 22,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000003',
      leadText: 'Buenas, consulto por mensajería: busco comprar un 3 ambientes en Belgrano. Tengo crédito aprobado y hasta 130000 USD para mudarme en 1 a 3 meses.',
      assistantText: 'Gracias, Valentina. Tomé nota de tu búsqueda de 3 ambientes en Belgrano con presupuesto de 130.000 USD y plazo de 1 a 3 meses.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
  },
  {
    id: 'b1000000-0000-4000-8000-000000000004',
    qualificationId: 'e1000000-0000-4000-8000-000000000004',
    name: 'Martín Acosta',
    email: 'martin.acosta@example.invalid',
    phone: '+54 11 4555-0104',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000002',
    needs: 'Compra de departamento 2 ambientes para vivienda',
    budgetAmount: 125000,
    budgetCurrency: 'USD',
    urgency: 'Inmediata (0-30 días)',
    zone: 'Recoleta',
    financing: 'Crédito aprobado',
    status: 'asignado',
    hoursAgo: 30,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000004',
      leadText: 'Busco un 2 ambientes en Recoleta para vivienda. Tengo 125000 USD con crédito aprobado y necesito concretar este mes.',
      assistantText: 'Excelente, Martín. Dejamos registrados tus datos para coordinar visitas a la brevedad.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
    assignment: {
      id: 'd1000000-0000-4000-8000-000000000004',
      sellerEmail: 'vendedor@example.invalid',
      assignedByEmail: 'supervisor@example.invalid',
      assignedHoursAgo: 3,
      firstContactMinutesAfterAssign: null,
    },
  },
  {
    id: 'b1000000-0000-4000-8000-000000000005',
    qualificationId: 'e1000000-0000-4000-8000-000000000005',
    name: 'Carolina Vega',
    email: 'carolina.vega@example.invalid',
    phone: '+54 11 4555-0105',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
    channel: 'simulated_messaging',
    formId: null,
    needs: 'Inversión departamento 3 ambientes en zona norte',
    budgetAmount: 160000,
    budgetCurrency: 'USD',
    urgency: '1 a 3 meses',
    zone: 'Núñez',
    financing: 'Contado / Propios',
    status: 'asignado',
    hoursAgo: 40,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000005',
      leadText: 'Hola, busco invertir en un 3 ambientes en Núñez. Presupuesto 160000 USD contado para definir en 1 a 3 meses.',
      assistantText: 'Perfecto, Carolina. Un asesor comercial se pondrá en contacto con opciones en Núñez.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
    assignment: {
      id: 'd1000000-0000-4000-8000-000000000005',
      sellerEmail: 'vendedor.norte@example.invalid',
      assignedByEmail: 'admin@example.invalid',
      assignedHoursAgo: 24,
      firstContactMinutesAfterAssign: 25,
    },
  },
  {
    id: 'b1000000-0000-4000-8000-000000000006',
    qualificationId: 'e1000000-0000-4000-8000-000000000006',
    name: 'Tomás Quiroga',
    email: 'tomas.quiroga@example.invalid',
    phone: '+54 11 4555-0106',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000002',
    needs: 'Monoambiente amplio para primera vivienda',
    budgetAmount: 105000,
    budgetCurrency: 'USD',
    urgency: '3 a 6 meses',
    zone: 'Palermo',
    financing: 'Crédito aprobado',
    status: 'en calificación',
    hoursAgo: 28,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000006',
      leadText: 'Estoy evaluando un monoambiente amplio en Palermo dentro de 3 a 6 meses, presupuesto 105000 USD con crédito.',
      assistantText: 'Registrado, Tomás. Vamos a revisar alternativas acordes a tu presupuesto.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
  },
  {
    id: 'b1000000-0000-4000-8000-000000000007',
    qualificationId: 'e1000000-0000-4000-8000-000000000007',
    name: 'Diego Navarro',
    email: 'diego.navarro@example.invalid',
    phone: '+54 11 4555-0107',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1211',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000001',
    needs: 'Averiguando valores de departamentos chicos',
    budgetAmount: 55000,
    budgetCurrency: 'USD',
    urgency: 'Explorando opciones',
    zone: 'Caballito',
    financing: 'Sin definir',
    status: 'no calificado',
    hoursAgo: 36,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000007',
      leadText: 'Solo estoy mirando precios en Caballito sin apuro, con un presupuesto cercano a 55000 USD.',
      assistantText: 'Gracias por la consulta, Diego. Dejamos registrada tu búsqueda exploratoria.',
      missingFields: [],
      nextQuestionKey: null,
    },
    qualify: true,
  },
  {
    id: 'b1000000-0000-4000-8000-000000000008',
    name: 'Camila Herrera',
    email: 'camila.herrera@example.invalid',
    phone: '+54 11 4555-0108',
    campaignId: '3bd11f3c-1dea-4f99-84b9-04826a6a1212',
    channel: 'form',
    formId: 'a1000000-0000-4000-8000-000000000002',
    needs: 'Departamento 2 ambientes con cochera cubierta',
    budgetAmount: 118000,
    budgetCurrency: 'USD',
    urgency: '1 a 3 meses',
    zone: 'Palermo',
    financing: null,
    status: 'en calificación',
    hoursAgo: 4,
    conversation: {
      id: 'c1000000-0000-4000-8000-000000000008',
      leadText: 'Hola, necesito saber si aceptan permuta parcial por un departamento en Palermo con cochera.',
      assistantText: 'El asistente no pudo responder. Este mensaje requiere revisión humana.',
      humanReviewRequired: true,
    },
    qualify: false,
  },
];

function buildConversationContext(lead) {
  return {
    contacto: { nombre: lead.name, email: lead.email, telefono: lead.phone },
    necesidades: lead.needs,
    presupuesto: lead.budgetAmount === null ? null : { monto: lead.budgetAmount, moneda: lead.budgetCurrency },
    urgencia: lead.urgency,
  };
}

function buildSummary(lead) {
  return [
    lead.needs && `Necesidad: ${lead.needs}`,
    lead.budgetAmount !== null && `Presupuesto: ${lead.budgetAmount} ${lead.budgetCurrency ?? ''}`.trim(),
    lead.urgency && `Urgencia: ${lead.urgency}`,
    lead.zone && `Zona: ${lead.zone}`,
    lead.financing && `Financiación: ${lead.financing}`,
  ].filter(Boolean).join('\n');
}

async function ensureRuleSet(client, ruleSet, statusOverride) {
  const { rows: [existing] } = await client.query(
    `SELECT version, name, status, threshold, discard_threshold AS "discardThreshold", rules
     FROM lead_scoring_rule_sets WHERE name = $1 ORDER BY version DESC LIMIT 1`,
    [ruleSet.name],
  );
  if (existing) return existing;
  const { rows: [inserted] } = await client.query(
    `INSERT INTO lead_scoring_rule_sets (threshold, discard_threshold, name, status, rules)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING version, name, status, threshold, discard_threshold AS "discardThreshold", rules`,
    [ruleSet.threshold, ruleSet.discardThreshold ?? null, ruleSet.name, statusOverride, JSON.stringify(ruleSet.rules)],
  );
  return inserted;
}

const pool = createPostgresPool();
try {
  const passwordHash = await hashPassword('Demo-Inmobiliaria-2026!');
  const userIdsByEmail = new Map();

  await inTransaction(pool, async (client) => {
    for (const [name, email, role] of DEMO_USERS) {
      await client.query(
        'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) ON CONFLICT (lower(email)) DO NOTHING',
        [name, email, passwordHash, role],
      );
    }
    const { rows: userRows } = await client.query(
      'SELECT id, lower(email) AS email FROM users WHERE lower(email) = ANY($1::text[])',
      [DEMO_USERS.map(([, email]) => email.toLowerCase())],
    );
    for (const row of userRows) userIdsByEmail.set(row.email, row.id);

    for (const campaign of CAMPAIGNS) {
      await client.query(
        `INSERT INTO campaigns (id, name, objective, status)
         VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
        [campaign.id, campaign.name, campaign.objective, campaign.status],
      );
      for (const channel of campaign.channels) {
        await client.query(
          `INSERT INTO campaign_channels (campaign_id, channel)
           VALUES ($1, $2) ON CONFLICT (campaign_id, channel) DO NOTHING`,
          [campaign.id, channel],
        );
      }
    }

    for (const form of FORMS) {
      await client.query(
        `INSERT INTO forms (id, name, campaign_id)
         VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [form.id, form.name, form.campaignId],
      );
    }

    await ensureRuleSet(client, RULE_V1, 'archived');
    const { rows: activeRows } = await client.query(
      "SELECT version FROM lead_scoring_rule_sets WHERE status = 'active' LIMIT 1",
    );
    const activeRule = await ensureRuleSet(client, RULE_V2, activeRows.length === 0 ? 'active' : 'draft');

    for (const lead of DEMO_LEADS) {
      const createdAt = new Date(Date.now() - lead.hoursAgo * 3_600_000);
      await client.query(
        `INSERT INTO leads (
          id, name, email, phone, campaign_id, channel, form_id,
          needs, budget_amount, budget_currency, urgency, zone, financing, status, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (id) DO NOTHING`,
        [
          lead.id, lead.name, lead.email, lead.phone, lead.campaignId, lead.channel, lead.formId,
          lead.needs, lead.budgetAmount, lead.budgetCurrency, lead.urgency, lead.zone, lead.financing,
          lead.status, createdAt,
        ],
      );

      const context = buildConversationContext(lead);
      await client.query(
        `INSERT INTO conversations (id, lead_id, created_at, context)
         VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO NOTHING`,
        [lead.conversation.id, lead.id, new Date(createdAt.getTime() + 60_000), JSON.stringify(context)],
      );

      const leadMsgId = lead.conversation.id.replace(/^c1/, 'c2');
      const assistantMsgId = lead.conversation.id.replace(/^c1/, 'c3');
      const leadMsgAt = new Date(createdAt.getTime() + 120_000);
      const assistantMsgAt = new Date(createdAt.getTime() + 125_000);
      const turnResult = lead.conversation.humanReviewRequired
        ? { assistantMessage: lead.conversation.assistantText, humanReviewRequired: true }
        : {
            assistantMessage: lead.conversation.assistantText,
            nextQuestionKey: lead.conversation.nextQuestionKey,
            missingFields: lead.conversation.missingFields,
            context,
            needsBudgetCurrencyClarification: false,
          };

      await client.query(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES ($1, $2, 'lead', $3, $4) ON CONFLICT (id) DO NOTHING`,
        [leadMsgId, lead.conversation.id, lead.conversation.leadText, leadMsgAt],
      );
      await client.query(
        `INSERT INTO messages (id, conversation_id, role, content, created_at, turn_result)
         VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb) ON CONFLICT (id) DO NOTHING`,
        [assistantMsgId, lead.conversation.id, lead.conversation.assistantText, assistantMsgAt, JSON.stringify(turnResult)],
      );

      if (lead.conversation.humanReviewRequired) {
        await client.query(
          `INSERT INTO conversation_reviews (assistant_message_id, conversation_id, created_at)
           VALUES ($1, $2, $3) ON CONFLICT (assistant_message_id) DO NOTHING`,
          [assistantMsgId, lead.conversation.id, assistantMsgAt],
        );
      }

      if (lead.qualify) {
        const result = scoreLead(lead, activeRule);
        await client.query(
          `INSERT INTO lead_qualifications (id, lead_id, rule_set_version, decision, score, breakdown, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT (id) DO NOTHING`,
          [
            lead.qualificationId,
            lead.id,
            activeRule.version,
            result.decision,
            result.score,
            JSON.stringify(result.breakdown),
            new Date(createdAt.getTime() + 180_000),
          ],
        );
      }

      if (lead.assignment) {
        const sellerId = userIdsByEmail.get(lead.assignment.sellerEmail);
        const assignedBy = userIdsByEmail.get(lead.assignment.assignedByEmail);
        if (sellerId && assignedBy) {
          const assignedAt = new Date(Date.now() - lead.assignment.assignedHoursAgo * 3_600_000);
          const sentAt = new Date(assignedAt.getTime() + 5_000);
          const firstContactAt = lead.assignment.firstContactMinutesAfterAssign == null
            ? null
            : new Date(assignedAt.getTime() + lead.assignment.firstContactMinutesAfterAssign * 60_000);
          await client.query(
            `INSERT INTO lead_assignments (
              id, lead_id, seller_id, assigned_by, qualification_id, assigned_at,
              first_contact_at, notification_status, notification_attempts, notification_sent_at, conversation_summary
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'sent', 1, $8, $9)
            ON CONFLICT DO NOTHING`,
            [
              lead.assignment.id,
              lead.id,
              sellerId,
              assignedBy,
              lead.qualificationId,
              assignedAt,
              firstContactAt,
              sentAt,
              buildSummary(lead),
            ],
          );
        }
      }
    }
  });
  console.log('Seed finalizado; datos de demostración listos (los registros existentes no se modificaron).');
} finally {
  await pool.end();
}
