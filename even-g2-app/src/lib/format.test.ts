import { describe, expect, it } from 'vitest'
import {
  CONVERSATION_BODY_LINES,
  MAX_CONVERSATION_PAGES,
  OLDER_MESSAGES_NOTE,
  buildConversationPages,
  formatMessageLine,
  formatRoomHeader,
  formatRoomItem,
  sanitizeDisplayText,
  sortRooms,
  splitRoomName,
  textWidthPx,
  truncateToWidth,
  wrapTextToLines,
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

describe('sanitizeDisplayText / formatMessageLine', () => {
  const base = new Date(2026, 11, 20, 10, 31).getTime()

  it('removes C0 control characters and lone UTF-16 surrogates', () => {
    const dirty = `안${String.fromCharCode(0)}녕${String.fromCharCode(7)}하${String.fromCharCode(11)}세${String.fromCharCode(31)}요${String.fromCharCode(0xd83d)}`
    expect(sanitizeDisplayText(dirty)).toBe('안녕하세요')
    // Valid surrogate pairs (emoji) are kept for replaceEmojis.
    expect(sanitizeDisplayText('좋아\uD83D\uDE02')).toBe('좋아\uD83D\uDE02')
  })

  it('formats a clean message line with no control chars or lone surrogates left', () => {
    const line = formatMessageLine({
      sender: `민수${String.fromCharCode(7)}`,
      text: `안${String.fromCharCode(0)}녕${String.fromCharCode(11)}하세요${String.fromCharCode(0xdc00)}`,
      time: base,
    })
    expect(line).toBe('[10:31] 민수: 안녕하세요')
    expect(line).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/)
    expect(/[\uD800-\uDFFF]/.test(line.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false)
  })

  it('flattens multi-line message text into a single line', () => {
    const line = formatMessageLine({ sender: '민수', text: '첫 줄\n\n둘째 줄', time: base })
    expect(line).toBe('[10:31] 민수: 첫 줄 둘째 줄')
  })

  it('replaces emoji in message text', () => {
    expect(formatMessageLine({ sender: '엄마', text: '밥 먹었어? 😂', time: base })).toContain('밥 먹었어? (웃음)')
  })
})

describe('wrapTextToLines', () => {
  it('wraps a long line to the G2 text width without splitting a surrogate pair', () => {
    const lines = wrapTextToLines('가'.repeat(40))
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(lines.join('')).toBe('가'.repeat(40))

    const emoji = wrapTextToLines('가'.repeat(30) + '😂'.repeat(5))
    for (const line of emoji) {
      expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line)).toBe(false)
    }
  })
})

describe('buildConversationPages (G2 screen pagination)', () => {
  const base = new Date(2026, 11, 20, 10, 31).getTime()

  it('returns a placeholder when there are no messages', () => {
    expect(buildConversationPages(room({ messages: [] }))).toEqual(['아직 표시할 메시지가 없습니다.'])
  })

  it('puts the newest messages at the top of page 0 and the oldest at the bottom', () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({
      sender: `사람${i + 1}`,
      text: `메시지 ${i + 1}`,
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages).toHaveLength(1)
    const lines = pages[0].split('\n')
    expect(lines).toHaveLength(6)
    expect(lines[0]).toBe('[10:36] 사람6: 메시지 6')
    expect(lines[5]).toBe('[10:31] 사람1: 메시지 1')
  })

  it('paginates at 6 display lines per page, newest page first', () => {
    const messages = Array.from({ length: 14 }, (_, i) => ({
      sender: '민수',
      text: `메시지 ${i + 1}`,
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages).toHaveLength(3) // 14 lines -> 6 + 6 + 2
    const p0 = pages[0].split('\n')
    expect(p0).toHaveLength(CONVERSATION_BODY_LINES)
    expect(p0[0]).toContain('메시지 14')
    expect(p0[5]).toContain('메시지 9')
    expect(pages[1].split('\n')[0]).toContain('메시지 8')
    expect(pages[2].split('\n')[0]).toContain('메시지 2')
    expect(pages[2].split('\n')[1]).toContain('메시지 1')
  })

  it('wraps every display line to the G2 width and keeps each page under 1,000 chars', () => {
    const messages = Array.from({ length: 100 }, (_, i) => ({
      sender: '민수',
      text: `메시지 ${i + 1} ` + '가'.repeat(40),
      time: base + i * 60_000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) {
      const lines = page.split('\n')
      expect(lines.length).toBeLessThanOrEqual(CONVERSATION_BODY_LINES)
      for (const line of lines) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
      expect(page.length).toBeLessThan(1000)
    }
    expect(pages[0]).toContain('메시지 100')
    expect(pages[pages.length - 1]).toContain('메시지 1 ')
  })

  it('continues a very long single message on the following pages instead of cutting it', () => {
    const text = '가'.repeat(3000)
    const pages = buildConversationPages(room({ messages: [{ sender: '민수', text, time: base }] }))
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) {
      expect(page.split('\n').length).toBeLessThanOrEqual(CONVERSATION_BODY_LINES)
      for (const line of page.split('\n')) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
      expect(page.length).toBeLessThan(1000)
    }
    const joined = pages.join('\n').replace(/\s+/g, '')
    expect(joined.endsWith(text)).toBe(true)
    expect(pages[0].startsWith('[10:31] 민수: 가')).toBe(true)
  })

  it('folds pages past the safety cap and marks the last page with the older-messages note', () => {
    const messages = Array.from({ length: 600 }, (_, i) => ({
      sender: '민수',
      text: `메시지 ${i + 1}`,
      time: base + i * 1000,
    }))
    const pages = buildConversationPages(room({ messages }))
    expect(pages).toHaveLength(MAX_CONVERSATION_PAGES)
    const lastLines = pages[pages.length - 1].split('\n')
    expect(lastLines.pop()).toBe(OLDER_MESSAGES_NOTE)
    expect(lastLines.length).toBeLessThanOrEqual(CONVERSATION_BODY_LINES - 1)
  })
})
