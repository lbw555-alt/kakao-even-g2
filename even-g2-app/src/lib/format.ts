import { replaceEmojis } from './emoji'
import type { Message, Room } from './protocol'

/**
 * Normalise a KakaoTalk room title:
 *   "모임방 15명" / "모임방15명" / "모임방 (15명)"  ->  name "모임방", memberCount 15
 * Must match android-bridge RoomNameNormalizer.kt.
 */
const MEMBER_SUFFIX_RE = /\s*[\(\[]?\s*(\d{1,4})\s*명\s*[\)\]]?\s*$/

export interface NormalizedRoomName {
  name: string
  memberCount: number | null
}

export function splitRoomName(raw: string): NormalizedRoomName {
  const trimmed = (raw ?? '').trim()
  const match = MEMBER_SUFFIX_RE.exec(trimmed)
  if (!match || match.index === 0) {
    return { name: trimmed.replace(/\s+/g, ' '), memberCount: null }
  }
  const name = trimmed.slice(0, match.index).trim().replace(/\s+/g, ' ')
  const memberCount = Number.parseInt(match[1], 10)
  return {
    name: name || trimmed.replace(/\s+/g, ' '),
    memberCount: Number.isFinite(memberCount) && memberCount > 0 ? memberCount : null,
  }
}

export function formatTime(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatTimeSeconds(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function limitChars(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/**
 * Even G2 display geometry (Even Hub docs: 576×288 px canvas, fixed 27 px line
 * height). A full-screen TextContainer with paddingLength 4 has a 568×280 px
 * inner area, so 10 lines of 27 px fit and the firmware never has to wrap a
 * line we already fitted. Widths are the G2 firmware font advances (measured
 * with @evenrealities/pretext for codepoints 32..126; Hangul 18 px).
 */
export const SCREEN_INNER_WIDTH = 568
export const WRAP_WIDTH = SCREEN_INNER_WIDTH - 8 // 560

const ASCII_WIDTHS = [
  5, 4, 6, 15, 13, 14, 16, 4, 7, 7, 8, 10, 5, 10, 5, 8, 12, 8, 12, 12, 13, 12, 12, 13, 12, 12, 4, 5, 10, 10, 10,
  12, 17, 14, 12, 12, 12, 11, 11, 12, 12, 6, 9, 12, 10, 16, 12, 12, 12, 12, 12, 12, 12, 12, 14, 16, 14, 14, 13,
  7, 8, 7, 10, 9, 4, 12, 11, 11, 11, 11, 10, 11, 11, 4, 7, 10, 4, 16, 11, 11, 11, 11, 8, 11, 8, 12, 12, 16, 12,
  12, 10, 9, 4, 9, 16,
]

export function charWidthPx(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp >= 32 && cp <= 126) return ASCII_WIDTHS[cp - 32]
  if (cp >= 0xac00 && cp <= 0xd7a3) return 18 // Hangul syllables
  if (cp >= 0x0400 && cp <= 0x04ff) return 22 // Cyrillic
  if (cp === 0x263a || cp === 0x2728 || cp === 0x2764) return 24
  if (cp < 32) return 0
  return 20 // CJK, kana, fullwidth punctuation, symbols
}

export function textWidthPx(value: string): number {
  let width = 0
  for (const ch of value) width += charWidthPx(ch)
  return width
}

/** Shorten a single line so it fits within `maxPx` pixels, appending '…'. */
export function truncateToWidth(value: string, maxPx: number = WRAP_WIDTH): string {
  if (textWidthPx(value) <= maxPx) return value
  const ellipsis = '…'
  const budget = maxPx - charWidthPx(ellipsis)
  let out = ''
  let width = 0
  for (const ch of value) {
    const cw = charWidthPx(ch)
    if (width + cw > budget) break
    out += ch
    width += cw
  }
  return out.replace(/\s+$/, '') + ellipsis
}

/** Label for one item of the G2 room list (max 64 chars per firmware rule). */
export function formatRoomItem(room: Room): string {
  const member = room.memberCount ? ` (${room.memberCount}명)` : ''
  const unread = room.unread && room.unread > 0 ? ` · ${room.unread}` : ''
  const time = room.updatedAt ? ` · ${formatTime(room.updatedAt)}` : ''
  const name = replaceEmojis(sanitizeDisplayText(room.name ?? ''))
  return limitChars(`${name}${member}${unread}${time}`, 64)
}

export function sortRooms(rooms: Room[]): Room[] {
  return [...rooms].sort((a, b) => {
    const diff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    return diff !== 0 ? diff : a.name.localeCompare(b.name, 'ko')
  })
}

export function formatRoomHeader(room: Room, page: number, pageCount: number): string {
  const member = room.memberCount ? ` (${room.memberCount}명)` : ''
  const pageLabel = pageCount > 1 ? ` · ${page + 1}/${pageCount}` : ''
  const name = replaceEmojis(sanitizeDisplayText(room.name ?? ''))
  return limitChars(`${name}${member}${pageLabel}`, 60)
}

// C0 control characters (tab and newlines are handled by the caller) and DEL.
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/**
 * Drop C0 control characters and lone UTF-16 surrogates so the G2 firmware
 * never receives invalid text. Valid surrogate pairs (emoji) pass through.
 */
export function sanitizeDisplayText(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1]
        i += 1
      }
      // A high surrogate without its low pair is dropped.
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue // lone low surrogate
    out += value[i]
  }
  return out.replace(CONTROL_CHARS_RE, '')
}

// G2 screen geometry: 10 lines fit (568×280 px, 27 px/line). The conversation
// screen spends 1 line on the header, 1 on each separator and 1 on the footer,
// leaving 6 lines for the conversation body.
export const CONVERSATION_BODY_LINES = 6
/** Safety cap on total pages; older pages past this are folded into a note. */
export const MAX_CONVERSATION_PAGES = 40
export const OLDER_MESSAGES_NOTE = '… 이전 메시지 더 있음'

/** One compact line per message: `[HH:mm] 보낸사람: 내용`. */
export function formatMessageLine(message: Message): string {
  const time = message.time ? formatTime(message.time) : ''
  const sender = replaceEmojis(sanitizeDisplayText((message.sender ?? '').trim()))
  const text = replaceEmojis(sanitizeDisplayText(message.text ?? '').replace(/\t/g, ' '))
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
  const body = text || '(내용 없음)'
  const prefix = [time ? `[${time}]` : '', sender].filter(Boolean).join(' ')
  return prefix ? `${prefix}: ${body}` : body
}

/**
 * Hard-wrap one line to the G2 text width (560 px). Iterates by code point
 * (`for...of`) so a surrogate pair is never split across two lines.
 */
export function wrapTextToLines(value: string, maxPx: number = WRAP_WIDTH): string[] {
  const lines: string[] = []
  let current = ''
  let width = 0
  for (const ch of value) {
    const cw = charWidthPx(ch)
    if (width + cw > maxPx && current.length > 0) {
      lines.push(current.replace(/\s+$/, ''))
      current = ''
      width = 0
      if (ch === ' ') continue
    }
    current += ch
    width += cw
  }
  if (current.length > 0 || lines.length === 0) lines.push(current.replace(/\s+$/, ''))
  return lines
}

/**
 * Paginate a room into G2 screens: each page holds at most 6 wrapped display
 * lines (with the header/separators/footer the controller reaches exactly 10
 * lines). Pages are newest-first and lines inside a page are newest at the top,
 * so page 0 shows the latest messages and SCROLL_BOTTOM (+1) turns to older
 * pages. A message longer than one page continues on the next page instead of
 * being cut. Every page stays far under the 1,000-character container limit
 * (6 lines × at most ~140 narrow chars), so nothing is truncated mid-page and
 * surrogate pairs are never split.
 */
export function buildConversationPages(room: Room): string[] {
  const messages = (room.messages ?? [])
    .map((message, index) => ({ message, index }))
    .sort((a, b) => (a.message.time ?? 0) - (b.message.time ?? 0) || a.index - b.index)
    .map((entry) => entry.message)
  if (messages.length === 0) return ['아직 표시할 메시지가 없습니다.']

  const displayLines: string[] = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const line = formatMessageLine(messages[i])
    if (!line) continue
    displayLines.push(...wrapTextToLines(line, WRAP_WIDTH))
  }
  if (displayLines.length === 0) return ['아직 표시할 메시지가 없습니다.']

  const maxLines = MAX_CONVERSATION_PAGES * CONVERSATION_BODY_LINES
  const truncated = displayLines.length > maxLines
  // Reserve the last slot of the last page for the "older messages" note.
  const kept = truncated ? displayLines.slice(0, maxLines - 1) : displayLines

  const pages: string[] = []
  for (let start = 0; start < kept.length; start += CONVERSATION_BODY_LINES) {
    pages.push(kept.slice(start, start + CONVERSATION_BODY_LINES).join('\n'))
  }
  if (truncated && pages.length > 0) {
    pages[pages.length - 1] = `${pages[pages.length - 1]}\n${OLDER_MESSAGES_NOTE}`
  }
  return pages
}
