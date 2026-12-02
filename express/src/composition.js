import { validateT4Completion } from './validators/t4Completion.js';
import { parseAiLimits } from "./config/aiLimits.js";
import { createPostgresAiTurnUsageRepository } from "./infra/aiTurnUsageRepository.js";
import { createApp } from "./app.js";
import { createPerformanceMetrics } from "./infra/performanceMetrics.js";
import { securityConfigFromEnv } from "./config/security.js";
import { createPostgresPool } from "./infra/postgres.js";
import {createPostgresCampaignRepository} from "./infra/campaignRepository.js";
import {makeCreateCampaign} from "./domain/campaigns/createCampaign.js";
import {makeListCampaigns} from "./domain/campaigns/listCampaign.js";
import { createPostgresUserRepository } from "./infra/userRepository.js";
import { hashPassword, verifyPassword } from "./infra/passwordHasher.js";
import { makeCreateUser } from "./domain/users/createUser.js";
import { makeLogin } from "./domain/users/login.js";
import { makeListUsers } from "./domain/users/listUsers.js";
import { makeGetUserById } from "./domain/users/getUserById.js";
import {makeGetCampaignById} from "./domain/campaigns/getCampaignById.js";
import { createPostgresCaptureRepository } from "./infra/captureRepository.js";
import { makeAddCampaignChannel } from "./domain/capture/addCampaignChannel.js";
import { makeListCampaignChannels } from "./domain/capture/listCampaignChannels.js";
import { makeListCampaignForms } from "./domain/capture/listCampaignForms.js";
import { makeCreateForm } from "./domain/capture/createForm.js";
import { makeGetFormById } from "./domain/capture/getFormById.js";
import { createJwtAuthenticator, createJwtIssuer } from "./infra/jwtAuthenticator.js";
import { createCommercialFollowUpRepository } from './infra/commercialFollowUpRepository.js';
import { createPublicConversationRepository } from './infra/publicConversationRepository.js';
import { createSimulatedMessagingAdapter } from './infra/simulatedMessagingAdapter.js';
import { createPostgresLeadRepository } from "./infra/leadRepository.js";
import { makeCreateLead } from "./domain/leads/createLead.js";
import { makeApplyQualificationData } from "./domain/leads/applyQualificationData.js";
import { makeQualificationUseCases } from "./domain/leads/qualifyLead.js";
import { createPostgresQualificationRepository } from "./infra/qualificationRepository.js";
import { createPostgresReadiness } from "./infra/postgresReadiness.js";
import { createPostgresConversationTurnRepository } from "./infra/conversationTurnRepository.js";
import { makeRunConversationTurn } from "./domain/ai/runConversationTurn.js";
import { makeAssignmentUseCases } from "./domain/assignments/assignmentUseCases.js";
import { createPostgresAssignmentRepository } from "./infra/assignmentRepository.js";
import { createAssignmentNotifier } from "./infra/assignmentNotifier.js";
import { createPostgresIdempotencyStore } from "./infra/idempotencyStore.js";
import { transactionalDatabase, withDatabaseTransaction } from './infra/transaction.js';
import { createConfiguredAiGateway } from './infra/configuredAiGateway.js';
import { createRequalificationExtraction } from './services/requalificationExtraction.js';



// Aquí elegimos los adaptadores y conectamos las dependencias.
export const performanceMetrics = createPerformanceMetrics({ enabled: process.env.PERFORMANCE_METRICS_ENABLED === '1' });
export const pool = createPostgresPool(process.env, { performanceMetrics });
const db = transactionalDatabase(pool);
const campaignRepository = createPostgresCampaignRepository(db);
const userRepository = createPostgresUserRepository(db);
const captureRepository = createPostgresCaptureRepository(db);
const leadRepository = createPostgresLeadRepository(db);
const publicConversations = createPublicConversationRepository(db, createPostgresLeadRepository);
const qualificationRepository = createPostgresQualificationRepository(db);
const qualification = makeQualificationUseCases({ qualificationRepository });
const applyQualificationData = makeApplyQualificationData({ qualificationRepository });
const conversationTurnRepository = createPostgresConversationTurnRepository(db, {
  transaction: execute => withDatabaseTransaction(db, execute),
  async qualifyPublic(leadId, context) {
    await applyQualificationData({ leadId, data: {
      needs: context.necesidades, urgency: context.urgencia,
      budgetAmount: context.presupuesto?.monto, budgetCurrency: context.presupuesto?.moneda,
    } });
    const active = await qualificationRepository.getActiveRuleSet();
    if (active) await qualification.qualifyLead(leadId, active.version, { reuseUnchanged: true });
  },
});
const idempotencyStore = createPostgresIdempotencyStore(db);
// Puede ser null si el gateway de IA no está configurado en este despliegue.
const aiGateway = await createConfiguredAiGateway(process.env, performanceMetrics);
const runConversationTurn = aiGateway && makeRunConversationTurn({
  validateCompletion: validateT4Completion, conversationTurnRepository, aiGateway,
  budget: { repository: createPostgresAiTurnUsageRepository(pool), limits: parseAiLimits() },
});
// La clave HS256 de usuarios se usa solo dentro de Express.
const secretHex = process.env.JWT_SECRET_HEX;
if (process.env.NODE_ENV === 'production' && !secretHex) throw new Error('JWT_SECRET_HEX es obligatoria en producción.');
const authenticate = createJwtAuthenticator({
  secretHex,
  findUserById: (id) => userRepository.findById(id),
});
const issueToken = createJwtIssuer({ secretHex });
// Agrupamos los casos de uso por funcionalidad.
export const useCases = {
  performanceMetrics,
  authenticate,
  security: securityConfigFromEnv(),
  idempotencyStore,
  idempotencyTransaction: execute => withDatabaseTransaction(db, execute),
  checkReadiness: createPostgresReadiness(pool),
  auth: {
    login: issueToken ? makeLogin({ userRepository, verifyPassword, issueToken, async upgradePassword(user, password) {
      if (user.passwordHash.startsWith('scrypt$')) {
        await userRepository.replacePasswordHash(user.id, user.passwordHash, await hashPassword(password));
      }
    } }) : null,
  },
  leads: {
    // Copia métodos como listLeads y createMessage al objeto que recibe el router.
    ...leadRepository,
    // Usa el caso de uso que aplica las reglas de negocio antes de guardar el lead.
    createLead: makeCreateLead({ leadRepository }),
    // Null cuando el gateway de IA no está configurado; el router responde 503.
    authenticate,
    runConversationTurn,
    durableTurn: Boolean(runConversationTurn),
  },
  commercialFollowUp: createCommercialFollowUpRepository(db),
  publicConversation: {
    repository: publicConversations, runConversationTurn,
    messaging: createSimulatedMessagingAdapter({ secret: process.env.MESSAGING_WEBHOOK_SECRET_HEX, register: publicConversations.fromMessaging }),
  },
  // Los casos de uso de captación comparten el mismo adaptador de persistencia.
  capture: {
    addCampaignChannel: makeAddCampaignChannel({ captureRepository }),
    listCampaignChannels: makeListCampaignChannels({ captureRepository }),
    listCampaignForms: makeListCampaignForms({ captureRepository }),
    listForms: () => captureRepository.listForms(),
    startPublicFromForm: publicConversations.fromForm,
    createForm: makeCreateForm({ captureRepository }),
    getFormById: makeGetFormById({ captureRepository }),
    // El JWT identifica al usuario; sus permisos se consultan en la base.
    authenticate,
  },
  qualification: {
    // Comparte la identidad JWT de usuarios, sin cambiar permisos de otras rutas.
    authenticate,
    applyQualificationData,
    ...makeQualificationUseCases({
      qualificationRepository, extractHistorical: createRequalificationExtraction(aiGateway, qualificationRepository),
    }),
  },
  assignments: {
    authenticate,
    ...makeAssignmentUseCases({
      repository: createPostgresAssignmentRepository(db),
      notify: createAssignmentNotifier(process.env.ASSIGNMENT_SMTP_URL),
    }),
  },
  users: {
    createUser: makeCreateUser({ userRepository, hashPassword }),
    listUsers: makeListUsers({ userRepository }),
    getUserById: makeGetUserById({ userRepository }),
    authenticate,
  },
  campaigns: {
    create: makeCreateCampaign({ campaignRepository }),
    list: makeListCampaigns({ campaignRepository }),
    getById: makeGetCampaignById({ campaignRepository })
  },
};

// Conservamos los comandos anteriores que importaban createCampaign.
export const createCampaign = useCases.campaigns.create;
export const listCampaigns = useCases.campaigns.list;

// La aplicación recibe los módulos que ya están implementados.
export const app = createApp(useCases);
