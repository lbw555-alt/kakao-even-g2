import { describe, expect, it } from 'vitest'
import { replaceEmojis } from './emoji'

describe('replaceEmojis', () => {
  it('replaces common emoji with Korean text labels', () => {
    expect(replaceEmojis('안녕😂❤️👍')).toBe('안녕(웃음)(하트)(좋아요)')
    expect(replaceEmojis('축하해🎉🔥')).toBe('축하해(축하)(불)')
  })

  it('handles variation selector forms and skin-tone modifiers', () => {
    expect(replaceEmojis('좋아👍🏻')).toBe('좋아(좋아요)')
    expect(replaceEmojis('하트❤️‍🔥')).toContain('(하트)')
  })

  it('falls back to (이모지) for unknown pictographs and leaves plain text intact', () => {
    expect(replaceEmojis('유니콘🦄')).toBe('유니콘(이모지)')
    expect(replaceEmojis('ㅋㅋㅋ ㅎㅎ 밥 먹자')).toBe('ㅋㅋㅋ ㅎㅎ 밥 먹자')
  })
})
