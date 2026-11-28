import {
  createHash,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto';

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const DUMMY_SALT = randomBytes(16).toString('hex');
const DUMMY_HASH = Buffer.alloc(SCRYPT_KEYLEN, 0x5a);

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function sha256(value: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export async function hashPassword(
  password: string,
): Promise<{ salt: string; verifier: string }> {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return {
    salt,
    verifier: `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${derived.toString('hex')}`,
  };
}

export async function verifyPassword(
  password: string,
  salt: string,
  verifier: string,
): Promise<boolean> {
  if (verifier.startsWith('scrypt$')) {
    const parts = verifier.split('$');
    const N = Number(parts[1] || SCRYPT_N);
    const r = Number(parts[2] || SCRYPT_R);
    const p = Number(parts[3] || SCRYPT_P);
    const expectedHex = parts[4] || '';
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  }

  // Legacy PoC imported verifier compatibility (N=16384, r=8, p=1, 64-byte hex)
  const expected = Buffer.from(verifier, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) return false;
  const actual = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: SCRYPT_MAXMEM,
  });
  return timingSafeEqual(actual, expected);
}

/**
 * Performs an equivalent-cost async hash when a login username does not exist
 * so response latency cannot be used as a username enumeration oracle.
 */
export async function verifyDummyPassword(password: string): Promise<boolean> {
  const actual = await scryptAsync(password, DUMMY_SALT, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return timingSafeEqual(actual, DUMMY_HASH) && false;
}

export function generateDeviceCredential(): {
  keyId: string;
  rawKey: string;
  secretDigest: string;
} {
  const keyId = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return {
    keyId,
    rawKey: `rd_dev_${keyId}_${secret}`,
    secretDigest: sha256(secret),
  };
}

export function parseDeviceCredential(
  raw: string,
): { keyId: string; secretDigest: string } | null {
  const m = /^rd_dev_([a-f0-9]{16})_([A-Za-z0-9_-]{32,64})$/.exec(raw);
  if (!m) return null;
  return {
    keyId: m[1]!,
    secretDigest: sha256(m[2]!),
  };
}

export function safeDigestEqual(hexA: string, hexB: string): boolean {
  const a = Buffer.from(hexA, 'hex');
  const b = Buffer.from(hexB, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}
