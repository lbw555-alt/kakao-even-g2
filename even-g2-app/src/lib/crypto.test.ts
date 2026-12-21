import { describe, expect, it } from 'vitest'
import {
  base64UrlToBytes,
  bytesToBase64,
  base64ToBytes,
  decryptText,
  encryptText,
  encryptTextWith,
  isEncryptedEnvelope,
} from './crypto'

// Cross-platform test vector shared with android-bridge CryptoTest.kt and SHARED_SPEC.md.
const VECTOR_PASSWORD = 'test-password-123'
const VECTOR_SALT_HEX = '000102030405060708090a0b0c0d0e0f'
const VECTOR_IV_HEX = '101112131415161718191a1b'
const VECTOR_PLAINTEXT = '안녕 G2 카카오톡!'
const VECTOR_ENVELOPE =
  'v1.AAECAwQFBgcICQoLDA0ODw.EBESExQVFhcYGRob.EoEoEEm4y2jyyHsta2qpIZm9N_6VHcNWBoDtCH2dvRxq8dCrNVNm'

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

describe('crypto', () => {
  it('reproduces the shared PBKDF2-SHA256(150000) + AES-256-GCM test vector', async () => {
    const out = await encryptTextWith(
      VECTOR_PLAINTEXT,
      VECTOR_PASSWORD,
      hexToBytes(VECTOR_SALT_HEX),
      hexToBytes(VECTOR_IV_HEX),
    )
    expect(out).toBe(VECTOR_ENVELOPE)
    await expect(decryptText(VECTOR_ENVELOPE, VECTOR_PASSWORD)).resolves.toBe(VECTOR_PLAINTEXT)
  })

  it('round-trips Korean text and binary-ish payloads with random salt/iv', async () => {
    const text = JSON.stringify({ roomId: '모임방', text: '내일 10시에 봐요 😂' })
    const env = await encryptText(text, 'correct horse battery')
    expect(env.startsWith('v1.')).toBe(true)
    expect(env.split('.').length).toBe(4)
    expect(isEncryptedEnvelope(env)).toBe(true)
    expect(env).not.toContain('모임방')
    await expect(decryptText(env, 'correct horse battery')).resolves.toBe(text)

    const env2 = await encryptText(text, 'correct horse battery')
    expect(env2).not.toBe(env) // random salt and iv
  })

  it('fails to decrypt with a wrong password', async () => {
    const env = await encryptText('secret', 'password-one')
    await expect(decryptText(env, 'password-two')).rejects.toThrow(/복호화 실패/)
  })

  it('rejects malformed envelopes', async () => {
    expect(isEncryptedEnvelope('plain text')).toBe(false)
    expect(isEncryptedEnvelope('v2.a.b.c')).toBe(false)
    await expect(decryptText('v1.a.b.c', 'whatever')).rejects.toThrow()
  })

  it('base64url and base64 helpers round-trip arbitrary bytes', () => {
    const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31 + 7) & 0xff)
    const b64 = bytesToBase64(bytes)
    expect(bytesToBase64(bytes)).toBe(b64)
    expect(Array.from(base64ToBytes(b64))).toEqual(Array.from(bytes))
    const url = 'AAECAwQFBgcICQoLDA0ODw'
    expect(Array.from(base64UrlToBytes(url))).toEqual(Array.from({ length: 16 }, (_, i) => i))
  })
})
