import { describe, expect, it } from 'vitest'
import {
  MAX_CONVERSATION_CHARS,
  OLDER_MESSAGES_NOTE,
  buildConversationPages,
  formatRoomHeader,
  formatRoomItem,
  sortRooms,
  splitRoomName,
  textWidthPx,
  truncateToWidth,
  WRAP_WIDTH,
} from './format'
import type { Room } from './protocol'

function room(partial: Partial<Room>): Room {
  return { id: '모임방', name: '모임방', messages: [], ...partial }
}

describe('splitRoomName (group member suffix normalisation)', () => {
  it('strips "15명" suffixes used by KakaoTalk group notifications', () => {
    expect(splitRoomName('모임방 15명')).toEqual({ name: '모임방', memberCount: 15 })
    expect(splitRoomName('모임방15명')).toEqual({ name: '모임방', memberCount: 15 })
    expect(splitRoomName('모임방 (15명)')).toEqual({ name: '모임방', memberCount: 15 })
    expect(splitRoomName('모임방(15명)')).toEqual({ name: '모임방', memberCount: 15 })
    expect(splitRoomName(' 모임방  15명 ')).toEqual({ name: '모임방', memberCount: 15 })
  })

  it('leaves ordinary and numeric room names alone', () => {
    expect(splitRoomName('엄마')).toEqual({ name: '엄마', memberCount: null })
    expect(splitRoomName('모임방 (15)')).toEqual({ name: '모임방 (15)', memberCount: null })
    expect(splitRoomName('15명')).toEqual({ name: '15명', memberCount: null })
    expect(splitRoomName('')).toEqual({ name: '', memberCount: null })
  })
})

describe('room list labels', () => {
  it('shows member count, unread count and time, and replaces emoji', () => {
    const label = formatRoomItem(
      room({ name: '모임방😂', memberCount: 15, unread: 2, updatedAt: new Date(2026, 11, 20, 10, 31).getTime() }),
    )
    expect(label).toBe('모임방(웃음) (15명) · 2 · 10:31')
  })

  it('omits unread when zero and limits label length', () => {
    const label = formatRoomItem(room({ name: '가'.repeat(80), unread: 0 }))
    expect(Array.from(label).length).toBeLessThanOrEqual(64)
    expect(label.endsWith('…')).toBe(true)
  })

  it('sorts rooms by latest activity', () => {
    const sorted = sortRooms([
      room({ id: 'a', name: 'A', updatedAt: 100 }),
      room({ id: 'b', name: 'B', updatedAt: 300 }),
      room({ id: 'c', name: 'C', updatedAt: 200 }),
    ])
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })

  it('builds a header with member count and page indicator', () => {
    expect(formatRoomHeader(room({ memberCount: 15 }), 0, 3)).toBe('모임방 (15명) · 1/3')
    expect(formatRoomHeader(room({}), 0, 1)).toBe('모임방')
  })

  it('truncates a long list row to the G2 text width with an ellipsis', () => {
    const prefix = '▶ '
    const longName = formatRoomItem(room({ name: '가'.repeat(60), memberCount: 15, unread: 2 }))
    const row = prefix + truncateToWidth(longName, WRAP_WIDTH - textWidthPx(prefix))
    expect(textWidthPx(row)).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(row.startsWith('▶ 가가')).toBe(true)
    expect(row.endsWith('…')).toBe(true)
    // Short rows are left untouched.
    expect(truncateToWidth('▶ 모임방 (15명) · 2 · 10:31', WRAP_WIDTH)).toBe('▶ 모임방 (15명) · 2 · 10:31')
  })
})

describe('buildConversationPages', () => {
  it('returns a placeholder when there are no messages', () => {
    expect(buildConversationPages(room({ messages: [] }))).toEqual(['아직 표시할 메시지가 없습니다.'])
  })

  it('puts every message on one compact newest-first page', () => {
    const base = new Date(2026, 11, 20, 10, 31).getTime()
    const messages = Array.from({ length: 6 }, (_, i) => ({
      sender: `사람${i + 1}`,
      text: `메시지 ${i + 1}`,
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages).toHaveLength(1)
    const lines = pages[0].split('\n')
    expect(lines).toHaveLength(6)
    // newest message at the top, oldest at the bottom
    expect(lines[0]).toBe('[10:36] 사람6: 메시지 6')
    expect(lines[5]).toBe('[10:31] 사람1: 메시지 1')
    expect(pages[0]).not.toMatch(/\d+\/\d+/)
  })

  it('flattens multi-line message text into a single line', () => {
    const pages = buildConversationPages(
      room({
        messages: [
          {
            sender: '민수',
            text: '첫 줄\n\n둘째 줄',
            time: new Date(2026, 11, 20, 10, 31).getTime(),
          },
        ],
      }),
    )
    expect(pages[0]).toBe('[10:31] 민수: 첫 줄 둘째 줄')
  })

  it('replaces emoji in message text', () => {
    const pages = buildConversationPages(
      room({ messages: [{ sender: '엄마', text: '밥 먹었어? 😂', time: Date.now() }] }),
    )
    expect(pages[0]).toContain('밥 먹었어? (웃음)')
  })

  it('keeps the newest messages within the G2 TextContainer cap and notes older ones', () => {
    const base = new Date(2026, 11, 20, 10, 0).getTime()
    const messages = Array.from({ length: 100 }, (_, i) => ({
      sender: '민수',
      text: `메시지 ${i + 1} ` + '가'.repeat(40),
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages).toHaveLength(1)
    expect(Array.from(pages[0]).length).toBeLessThanOrEqual(MAX_CONVERSATION_CHARS)
    const lines = pages[0].split('\n')
    expect(lines[0]).toContain('메시지 100')
    expect(lines[lines.length - 1]).toBe(OLDER_MESSAGES_NOTE)
    expect(pages[0]).not.toContain('메시지 1 ')
  })

  it('truncates a single oversized message to the cap', () => {
    const pages = buildConversationPages(
      room({ messages: [{ sender: '민수', text: '가'.repeat(3000), time: Date.now() }] }),
    )
    expect(pages).toHaveLength(1)
    expect(Array.from(pages[0]).length).toBeLessThanOrEqual(MAX_CONVERSATION_CHARS)
    expect(pages[0].endsWith('…')).toBe(true)
    expect(pages[0]).not.toContain(OLDER_MESSAGES_NOTE)
  })

  it('fits the older-messages note when the newest message alone is oversized', () => {
    const base = new Date(2026, 11, 20, 10, 0).getTime()
    const pages = buildConversationPages(
      room({
        messages: [
          { sender: '민수', text: '예전 메시지', time: base },
          { sender: '민수', text: '가'.repeat(3000), time: base + 60_000 },
        ],
      }),
    )
    expect(pages).toHaveLength(1)
    expect(Array.from(pages[0]).length).toBeLessThanOrEqual(MAX_CONVERSATION_CHARS)
    expect(pages[0].split('\n').pop()).toBe(OLDER_MESSAGES_NOTE)
  })
})
