/**
 * Shared encryption spec (must match android-bridge Crypto.kt 100%):
 *
 *   envelope = "v1." + b64url(salt[16]) + "." + b64url(iv[12]) + "." + b64url(ciphertext || gcmTag[16])
 *   key      = PBKDF2-HMAC-SHA256(password UTF-8, salt, 150000 iterations, 32 bytes)
 *   cipher   = AES-256-GCM, 128-bit tag, no AAD
 *   b64url   = RFC 4648 base64url without padding
 *   plaintext is always a UTF-8 string
 */

const ITERATIONS = 150_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x4000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid base64url value');
  const padded = value.length % 4 === 0 ? value : value + '='.repeat(4 - (value.length % 4));
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x4000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export async function deriveAesKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: KEY_BYTES },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt with explicit salt/iv. Exported only for deterministic test vectors. */
export async function encryptTextWith(
  plaintext: string,
  password: string,
  salt: Uint8Array,
  iv: Uint8Array,
): Promise<string> {
  if (salt.length !== SALT_BYTES) throw new Error('salt must be 16 bytes');
  if (iv.length !== IV_BYTES) throw new Error('iv must be 12 bytes');
  const key = await deriveAesKey(password, salt);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource, tagLength: 128 },
    key,
    textEncoder.encode(plaintext),
  );
  return `v1.${bytesToBase64Url(salt)}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function encryptText(plaintext: string, password: string): Promise<string> {
  return encryptTextWith(plaintext, password, randomBytes(SALT_BYTES), randomBytes(IV_BYTES));
}

export function isEncryptedEnvelope(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  if (parts[0] !== 'v1') return false;
  return parts.slice(1).every((p) => p.length > 0 && /^[A-Za-z0-9_-]+$/.test(p));
}

export async function decryptText(envelope: string, password: string): Promise<string> {
  const parts = envelope.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('지원하지 않는 암호 형식입니다');
  const salt = base64UrlToBytes(parts[1]);
  const iv = base64UrlToBytes(parts[2]);
  const ciphertext = base64UrlToBytes(parts[3]);
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES) throw new Error('암호 헤더가 손상되었습니다');
  const key = await deriveAesKey(password, salt);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource, tagLength: 128 },
      key,
      ciphertext as unknown as BufferSource,
    );
    return textDecoder.decode(plain);
  } catch {
    throw new Error('복호화 실패: 내용 암호가 맞지 않거나 데이터가 손상되었습니다');
  }
}
