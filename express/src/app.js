import express from "express";
import { parseSecurityConfig } from "./config/security.js";
import { securityHeaders, originPolicy, createSecurityLimits } from "./middlewares/security.js";
import routes from "./routes/index.js";
import { createCampaignRouter } from "./routes/campaigns.js";
import { createUserRouter } from "./routes/users.js";
import { createAuthRouter } from "./routes/auth.js";
import { createCaptureRouter } from "./routes/capture.js";
import { createCommercialFollowUpRouter } from './routes/commercialFollowUp.js';
import { createPublicConversationRouter } from './routes/publicConversation.js';
import { createLeadRouter } from "./routes/leads.js";
import { createQualificationRouter } from "./routes/qualification.js";
import { createReadinessController } from "./controllers/readinessController.js";
import { createAssignmentRouter } from "./routes/assignments.js";
import { createIdempotencyMiddleware } from "./middlewares/idempotency.js";
import { createInMemoryIdempotencyStore } from "./infra/memoria/inMemoryIdempotencyStore.js";
import notFound from "./middlewares/notFound.js";
import errorHandler from "./middlewares/errorHandler.js";
import { requestContext } from "./http/requestContext.js";

export function createApp({
  authenticate,
  performanceMetrics,
  security,
  campaigns,
  users,
  capture,
  leads,
  auth,
  qualification,
  assignments,
  publicConversation,
  commercialFollowUp,
  checkReadiness,
  writeRequestLog,
  idempotencyTransaction,
  idempotencyStore = createInMemoryIdempotencyStore(),
} = {}) {
  const app = express();
  if (performanceMetrics?.enabled) app.use(performanceMetrics.middleware);
  // Middleware reutilizable de idempotencia; en producción usa PostgreSQL y en pruebas en memoria.
  const idempotency = createIdempotencyMiddleware(idempotencyStore, { transaction: idempotencyTransaction });
  const externalIdempotency = idempotencyTransaction ? createIdempotencyMiddleware(idempotencyStore, { recoverable: true }) : idempotency;

  const authenticateUser = authenticate ?? users?.authenticate ?? leads?.authenticate ?? qualification?.authenticate ?? capture?.authenticate ?? assignments?.authenticate ?? (async () => null);
  const config = parseSecurityConfig(security);
  const limits = createSecurityLimits(config);
  app.disable("x-powered-by");
  if (config.trustedProxy) app.set('trust proxy', config.trustedProxy);
  app.use(requestContext(writeRequestLog));
  app.use(securityHeaders());
  app.use(originPolicy(config.allowedOrigins));
  app.use("/auth/login", limits.login);
  app.use("/public", limits.public);

  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });

  // Primero interpretamos el JSON; después ejecutamos las rutas.
  app.use(express.json({ limit: "100kb" }));

  // Conservamos las rutas existentes.
  app.use(routes);
  app.get("/ready", createReadinessController(checkReadiness));

  if (capture !== undefined) app.use(createCaptureRouter({ ...capture, authenticate: capture.authenticate ?? authenticateUser, idempotency }));
  if (commercialFollowUp) app.use(createCommercialFollowUpRouter({ ...commercialFollowUp, authenticate: authenticateUser }));
  if (publicConversation) app.use(createPublicConversationRouter({ ...publicConversation, idempotency }));
  // Registra las rutas de leads, conversaciones y mensajes en Express.
  if (leads !== undefined) app.use(createLeadRouter({ ...leads, authenticate: leads.authenticate ?? authenticateUser, idempotency, turnIdempotency: externalIdempotency, turnLimit: limits.ai }));
  if (qualification !== undefined) app.use(createQualificationRouter({ ...qualification, authenticate: qualification.authenticate ?? authenticateUser, canAccessLead: qualification.canAccessLead ?? leads?.canAccessLead, idempotency, externalIdempotency, bulkLimit: limits.bulk }));
  if (assignments !== undefined) app.use("/assignments", createAssignmentRouter({ ...assignments, authenticate: assignments.authenticate ?? authenticateUser, idempotency, externalIdempotency }));
  if (auth !== undefined) app.use("/auth", createAuthRouter(auth));

  if (users !== undefined) {
    app.use("/users", createUserRouter({ ...users, authenticate: users.authenticate ?? authenticateUser, idempotency }));
  }

  if (campaigns !== undefined) {
    
    app.use( "/campaigns", createCampaignRouter({ 
      // El router recibe solamente la función que necesita.
        createCampaign: campaigns.create,
        listCampaigns: campaigns.list,
        getCampaignById: campaigns.getById,
        authenticate: campaigns.authenticate ?? authenticateUser,
        idempotency,
      }),
    );
  }

  // Estos manejadores siempre quedan después de las rutas.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}

// Mantiene las pruebas generales independientes de PostgreSQL.
// El servidor real utiliza la app preparada en composition.js.
export default createApp();
