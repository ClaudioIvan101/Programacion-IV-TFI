import { HttpError } from '../http/HttpError.js';
import { logRequestError, REQUEST_ID_HEADER } from '../http/requestContext.js';

const responses = {
  400: ['INVALID_REQUEST', 'Invalid request'],
  401: ['UNAUTHENTICATED', 'Autenticación requerida.'],
  403: ['FORBIDDEN', 'Acceso denegado.'],
  404: ['NOT_FOUND', 'Not found'],
  405: ['METHOD_NOT_ALLOWED', 'Method not allowed'],
  409: ['CONFLICT', 'Conflicto con el estado actual.'],
  413: ['PAYLOAD_TOO_LARGE', 'El cuerpo excede el tamaño permitido.'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'El tipo de contenido no está admitido.'],
  422: ['VALIDATION_FAILED', 'Datos inválidos.'],
  429: ['RATE_LIMITED', 'Demasiadas solicitudes. Intente nuevamente más tarde.'],
  502: ['BAD_GATEWAY', 'No se pudo completar la solicitud.'],
  503: ['SERVICE_UNAVAILABLE', 'Servicio no disponible.'],
  504: ['DEADLINE_EXCEEDED', 'Se agotó el tiempo de espera.'],
};

export default function errorHandler(err, _req, res, _next) {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
    ? err.status
    : 500;
  const [code, defaultMessage] = responses[status] ?? (status < 500
    ? responses[400]
    : ['INTERNAL_ERROR', 'Internal server error']);

  logRequestError(status, code);
  if (res.headersSent) {
    // Ya no se puede reemplazar el cuerpo y el handler por defecto escribiría el stack.
    res.destroy();
    return;
  }

  let message = defaultMessage;
  if (err instanceof HttpError && err.message) message = err.message;
  if (status === 400 && err?.type === 'entity.parse.failed') message = 'Invalid JSON body';

  res.status(status).json({ error: { code, message, request_id: res.get(REQUEST_ID_HEADER) } });
}
