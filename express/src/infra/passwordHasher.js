import { scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import argon2 from 'argon2';

const scrypt = promisify(scryptCallback);
const legacyOptions = { N: 16384, r: 8, p: 1 };
// OWASP's Argon2id baseline, expressed in KiB, iterations and lanes.
export const passwordHashOptions = Object.freeze({ type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1, hashLength: 32 });
// Precomputed, non-secret dummy PHC avoids performing KDF work at server startup.
const dummyHash = "$argon2id$v=19$m=19456,t=2,p=1$2Q6FKCwgliKG+LWV8WgJhQ$9Up4aBpCdYrnzfU8gPTGCy4Nxl0foVh8yF4eCBDeTZY";

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length > 1024) throw new TypeError('Contraseña inválida.');
  return argon2.hash(password, passwordHashOptions);
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || password.length > 1024) return false;
  if (encoded === undefined || encoded === null) {
    // Unknown accounts perform the same primary KDF work without a fake domain hash.
    await argon2.verify(dummyHash, password);
    return false;
  }
  if (typeof encoded !== 'string') return false;
  if (encoded.startsWith('$argon2id$')) {
    const parameters = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]{16,128}\$[A-Za-z0-9+/]{16,128}$/.exec(encoded);
    if (!parameters) return false;
    const [, memory, time, lanes] = parameters.map((value, i) => i ? Number(value) : value);
    if (memory < 8 * lanes || memory > 262144 || time < 1 || time > 10 || lanes < 1 || lanes > 8) return false;
    try { return await argon2.verify(encoded, password); } catch { return false; }
  }
  // Verification-only compatibility: never generate new legacy hashes.
  const parts = encoded.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[0-9a-f]{32}$/.test(parts[1]) || !/^[0-9a-f]{128}$/.test(parts[2])) return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = await scrypt(password, Buffer.from(parts[1], 'hex'), expected.length, legacyOptions);
  return timingSafeEqual(actual, expected);
}
