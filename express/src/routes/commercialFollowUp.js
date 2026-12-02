import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/HttpError.js';
import { requireUserRole } from '../middlewares/requireUserRole.js';

const period = z.strictObject({ from: z.iso.date(), to: z.iso.date(), campaignId: z.uuid().optional() })
  .refine(({ from, to }) => from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86_400_000);
const resolution = z.strictObject({
  response: z.string().trim().min(1).max(2000).refine(value => value.isWellFormed() && !value.includes('\0')),
});

export function createCommercialFollowUpRouter({ authenticate, pendingReviews, resolveReview, conversions }) {
  const router = Router();
  const manager = requireUserRole(authenticate, 'administrador', 'supervisor');
  router.use(['/reviews', '/metrics'], manager, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/reviews', async (req, res) => {
    if (Object.keys(req.query).length) throw new HttpError(400, 'Datos inválidos.');
    return res.json(await pendingReviews());
  });
  router.post('/reviews/:id/resolve', async (req, res) => {
    if (!req.is('application/json')) throw new HttpError(415, 'Enviá datos como JSON.');
    const body = resolution.safeParse(req.body);
    if (Object.keys(req.query).length || !z.uuid().safeParse(req.params.id).success || !body.success) throw new HttpError(400, 'Datos inválidos.');
    const result = await resolveReview(req.params.id, res.locals.actor.id, body.data.response);
    if (!result) throw new HttpError(404, 'Revisión no encontrada.');
    if (result.alreadyResolved) throw new HttpError(409, 'Esta revisión ya fue resuelta.');
    return res.json(result);
  });
  router.get('/metrics/conversions', async (req, res) => {
    const filters = period.safeParse(req.query);
    if (!filters.success) throw new HttpError(400, 'Ingresá un período válido de hasta un año.');
    return res.json(await conversions(filters.data));
  });
  return router;
}
