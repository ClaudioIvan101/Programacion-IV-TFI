import { timingSafeEqual } from 'node:crypto';

export function createSimulatedMessagingAdapter({ secret, register }) {
  if (secret && !/^[a-fA-F0-9]{64}$/.test(secret)) {
    throw new Error('MESSAGING_WEBHOOK_SECRET_HEX debe tener 64 caracteres hexadecimales.');
  }
  const expected = secret ? Buffer.from(secret, 'hex') : null;
  return {
    authenticates(received) {
      return Boolean(expected && typeof received === 'string' && /^[a-fA-F0-9]{64}$/.test(received)
        && timingSafeEqual(expected, Buffer.from(received, 'hex')));
    },
    register,
  };
}
