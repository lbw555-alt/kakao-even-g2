import { describe, expect, it } from 'vitest'
import { parseStatePayload, validateSettings, QUICK_REPLIES, MENU_VOICE, MENU_BACK } from './protocol'

describe('parseStatePayload', () => {
  it('parses the bridge state plaintext defensively', () => {
    const payload = parseStatePayload(
      JSON.stringify({
        v: 1,
        updatedAt: 123,
        rooms: [
          {
            id: '모임방',
            name: '모임방',
            memberCount: 15,
            unread: 2,
            updatedAt: 120,
            canReply: true,
            messages: [{ sender: '민수', text: '밥 먹자', time: 119, extra: 'drop' }],
            secret: 'drop me',
          },
          { name: '' },
        ],
      }),
    )
    expect(payload.rooms).toHaveLength(1)
    expect(payload.rooms[0]).toMatchObject({ id: '모임방', name: '모임방', memberCount: 15, unread: 2, canReply: true })
    expect(payload.rooms[0].messages[0]).toEqual({ sender: '민수', text: '밥 먹자', time: 119 })
    expect('secret' in payload.rooms[0]).toBe(false)
  })

  it('throws on invalid JSON', () => {
    expect(() => parseStatePayload('not json')).toThrow()
  })
})

describe('validateSettings', () => {
  const valid = {
    serverUrl: 'https://kakao-even-g2-relay.onrender.com',
    accessKey: '0123456789ab',
    contentPass: '12345678',
  }

  it('accepts valid settings', () => {
    expect(validateSettings(valid)).toEqual({ ok: true, errors: {} })
  })

  it('enforces https, 12+ server key and 8+ content pass', () => {
    expect(validateSettings({ ...valid, serverUrl: 'http://example.com' }).errors.serverUrl).toBeTruthy()
    expect(validateSettings({ ...valid, serverUrl: 'not a url' }).errors.serverUrl).toBeTruthy()
    expect(validateSettings({ ...valid, serverUrl: 'http://localhost:8787' }).ok).toBe(true)
    expect(validateSettings({ ...valid, accessKey: 'short' }).errors.accessKey).toBeTruthy()
    expect(validateSettings({ ...valid, contentPass: '1234567' }).errors.contentPass).toBeTruthy()
  })
})

describe('glasses menu constants', () => {
  it('has quick replies plus voice fallback and back', () => {
    expect(QUICK_REPLIES.length).toBeGreaterThanOrEqual(3)
    expect(QUICK_REPLIES.length + 2).toBeLessThanOrEqual(20)
    expect(MENU_VOICE).toBe('음성 답장')
    expect(MENU_BACK).toBe('목록으로')
  })
})
