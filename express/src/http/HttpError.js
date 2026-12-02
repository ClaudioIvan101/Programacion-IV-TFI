// Los adaptadores HTTP deben pasar solo mensajes aptos para el cliente.
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
