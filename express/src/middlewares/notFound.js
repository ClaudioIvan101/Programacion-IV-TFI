import { HttpError } from '../http/HttpError.js';

export default function notFound() {
  throw new HttpError(404);
}
