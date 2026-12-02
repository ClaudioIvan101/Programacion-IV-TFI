import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/HttpError.js';
import {
  CampaignNotFoundError,
  DuplicateChannelError,
  FormNotFoundError,
  InvalidCaptureError,
} from '../domain/capture/errors.js';

const id = z.string().uuid();

// Ninguna de estas rutas admite parámetros de consulta.
const query = z.strictObject({});
// La forma estricta del cuerpo rechaza campos adicionales antes de llamar al caso de uso.
const channelBody = z.strictObject({
  channel: z.enum(['form', 'simulated_messaging']),
});
const formBody = z.strictObject({
  name: z.string().trim().min(1).max(200),
  // Un formulario puede existir sin estar asociado a una campaña.
  campaignId: id.nullable().optional(),
});
const publicText = (max) => z.string().trim().min(1).max(max)
  .refine((value) => value.isWellFormed() && !value.includes('\0'));
const publicPhone = z.string().trim().max(40).refine((value) => {
  if (!value.isWellFormed() || value.includes('\0') || !/^\+?[\d\s().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '').length;
  return digits >= 7 && digits <= 15;
});
export const publicContact = z.strictObject({
  name: publicText(120),
  email: z.string().trim().max(254).email().optional(),
  phone: publicPhone.optional(),
  needs: publicText(2000).optional(),
}).refine(({ email, phone }) => Boolean(email || phone));
const unavailableForm = 'El formulario no está habilitado para recibir consultas.';

const noop = (_req, _res, next) => next();

// Los casos de uso se inyectan para probar las rutas sin depender de PostgreSQL.
export function createCaptureRouter({
  addCampaignChannel,
  listCampaignChannels,
  listCampaignForms,
  listForms,
  createForm,
  getFormById,
  createLeadFromForm,
  startPublicFromForm,
  authenticate = async () => null,
  idempotency = noop,
}) {
  const router = Router();

  // Primero se verifica la identidad; después se aplica el permiso de captación.
  // Si no hay un autenticador configurado, las rutas siguen cerradas.
  const protect = async (req, res, next) => {
    const user = await authenticate(req.get('Authorization'));

    // Sin identidad válida, se devuelve el desafío Bearer; con identidad válida pero sin permiso, se devuelve 403.
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      throw new HttpError(401);
    }

    // Se usa el rol actual del usuario, no un rol guardado en el JWT.
    if (user.status !== 'active' || user.role !== 'administrador') {
      throw new HttpError(403, 'Acceso denegado.');
    }

    res.locals.actor = user;
    next();
  };

  // Las rutas traducen errores del dominio a HTTP. Los inesperados
  // se propagan al manejador general de Express.
  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof InvalidCaptureError) {
        throw new HttpError(400, 'Datos inválidos.');
      }
      if (error instanceof CampaignNotFoundError || error instanceof FormNotFoundError) {
        throw new HttpError(404, 'Recurso no encontrado.');
      }
      if (error instanceof DuplicateChannelError) {
        throw new HttpError(409, 'Canal ya asociado.');
      }
      throw error;
    }
  };

  const validate = (req, schema) => {
    // Admitir parámetros como charset sin dejar de exigir application/json.
    const contentType = req.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    }

    const result = schema.safeParse(req.body);
    if (!result.success) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    return result.data;
  };

  // Canales: cada operación se aplica a una campaña identificada por su ID.
  router.post('/campaigns/:id/channels', protect, idempotency, handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }

    const body = validate(req, channelBody);
    res.status(201).json(await addCampaignChannel(req.params.id, body.channel));
  }));

  router.get('/campaigns/:id/channels', protect, handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }

    // Una lista vacía es válida; el caso de uso distingue una campaña que no existe.
    res.json(await listCampaignChannels(req.params.id));
  }));

  // Formularios: se consultan por su propio ID, tengan o no campaña.
  router.get('/campaigns/:id/forms', protect, handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }

    res.json(await listCampaignForms(req.params.id));
  }));

  router.post('/forms', protect, idempotency, handle(async (req, res) => {
    if (!query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }

    const body = validate(req, formBody);
    res.status(201).json(await createForm(body));
  }));

  router.get('/forms', protect, handle(async (req, res) => {
    if (!query.safeParse(req.query).success) throw new HttpError(400, 'Datos inválidos.');
    res.json(await listForms());
  }));

  // El enlace público no expone datos de campañas ni datos de otros interesados.
  router.get('/public/forms/:id', handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    const { name, campaignId } = await getFormById(req.params.id);
    if (campaignId && !(await listCampaignChannels(campaignId)).includes('form')) {
      throw new HttpError(409, unavailableForm);
    }
    res.json({ name });
  }));

  router.post('/public/forms/:id', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, idempotency, handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    const body = validate(req, publicContact);
    const received = startPublicFromForm ? await startPublicFromForm(req.params.id, body) : await createLeadFromForm(req.params.id, body);
    if (!received) {
      throw new HttpError(409, unavailableForm);
    }
    res.status(201).json({ received: true, ...(startPublicFromForm && { conversation: received }) });
  }));

  router.get('/forms/:id', protect, handle(async (req, res) => {
    if (!id.safeParse(req.params.id).success || !query.safeParse(req.query).success) {
      throw new HttpError(400, 'Datos inválidos.');
    }

    res.json(await getFormById(req.params.id));
  }));

  return router;
}
