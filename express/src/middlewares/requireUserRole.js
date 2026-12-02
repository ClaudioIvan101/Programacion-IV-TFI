import { HttpError } from '../http/HttpError.js';

export function requireUserRole(authenticate, ...allowedRoles) {
  return async function protect(req, res, next) {
    const user = await authenticate(req.get('Authorization'));
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      throw new HttpError(401);
    }

    // La autorización usa el estado y el rol actuales que devuelve el autenticador.
    if (user.status !== 'active' || !allowedRoles.includes(user.role)) {
      throw new HttpError(403);
    }
    res.locals.actor = user;
    next();
  };
}
