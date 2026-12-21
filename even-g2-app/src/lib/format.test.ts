import { describe, expect, it } from 'vitest'
import {
  buildConversationPages,
  formatRoomHeader,
  formatRoomItem,
  sortRooms,
  splitRoomName,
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
})

describe('buildConversationPages', () => {
  it('returns a placeholder when there are no messages', () => {
    expect(buildConversationPages(room({ messages: [] }))).toEqual(['아직 표시할 메시지가 없습니다.'])
  })

  it('formats sender, time and text and puts the newest page first', () => {
    const base = new Date(2026, 11, 20, 10, 31).getTime()
    const messages = Array.from({ length: 6 }, (_, i) => ({
      sender: `사람${i + 1}`,
      text: `메시지 ${i + 1}`,
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages.length).toBeGreaterThan(1)
    // page 0 must contain the latest message
    expect(pages[0]).toContain('메시지 6')
    expect(pages[0]).not.toContain('메시지 1\n')
    // the last page contains the oldest message
    expect(pages[pages.length - 1]).toContain('메시지 1')
    expect(pages[0]).toMatch(/\[\d{2}:\d{2}\] 사람6/)
  })

  it('replaces emoji in message text', () => {
    const pages = buildConversationPages(
      room({ messages: [{ sender: '엄마', text: '밥 먹었어? 😂', time: Date.now() }] }),
    )
    expect(pages[0]).toContain('밥 먹었어? (웃음)')
  })
})
