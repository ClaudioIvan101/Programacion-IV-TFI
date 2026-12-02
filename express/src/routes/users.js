import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/HttpError.js';
import { DuplicateEmailError, InvalidUserError } from '../domain/users/createUser.js';
import { requireUserRole } from '../middlewares/requireUserRole.js';

// Valida los datos para crear un usuario.
const bodySchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(254).email(),
  password: z.string().min(12).max(1024),
  role: z.enum(['administrador', 'supervisor', 'vendedor']),
});
const querySchema = z.strictObject({});
const idSchema = z.string().uuid();

const noop = (_req, _res, next) => next();

export function createUserRouter({ createUser, listUsers, getUserById, authenticate = async () => null, idempotency = noop }) {
  const router = Router();
  // Exige un administrador activo y autenticado.
  router.use(requireUserRole(authenticate, 'administrador'));
  // POST /users crea un usuario.
  router.post('/', idempotency, async (req, res) => {
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    }
    const body = bodySchema.safeParse(req.body);
    if (!body.success || !querySchema.safeParse(req.query).success) throw new HttpError(400, 'Datos inválidos.');
    try {
      return res.status(201).json(await createUser(body.data));
    } catch (error) {
      if (error instanceof DuplicateEmailError) throw new HttpError(409, 'El correo ya está registrado.');
      if (error instanceof InvalidUserError) throw new HttpError(400, 'Datos inválidos.');
      throw error;
    }
  });
  // GET /users lista los usuarios.
  router.get('/', async (req, res) => {
    if (!querySchema.safeParse(req.query).success) throw new HttpError(400, 'Datos inválidos.');
    return res.json(await listUsers());
  });
  // GET /users/:id busca un usuario por ID.
  router.get('/:id', async (req, res) => {
    if (!idSchema.safeParse(req.params.id).success || !querySchema.safeParse(req.query).success) throw new HttpError(400, 'Datos inválidos.');
    const user = await getUserById(req.params.id);
    if (!user) throw new HttpError(404, 'Usuario no encontrado.');
    return res.json(user);
  });
  return router;
}
