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

/** Label for one item of the G2 room list (max 64 chars per firmware rule). */
export function formatRoomItem(room: Room): string {
  const member = room.memberCount ? ` (${room.memberCount}명)` : ''
  const unread = room.unread && room.unread > 0 ? ` · ${room.unread}` : ''
  const time = room.updatedAt ? ` · ${formatTime(room.updatedAt)}` : ''
  return limitChars(replaceEmojis(`${room.name}${member}${unread}${time}`), 64)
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
  return limitChars(replaceEmojis(`${room.name}${member}${pageLabel}`), 60)
}

// G2 TextContainer limits (Even Hub SDK 0.0.16):
//   - createStartUpPageContainer / rebuildPageContainer: max 1000 chars
//   - textContainerUpgrade: max 2000 chars
// The glasses controller wraps the page text with the room header (max 60),
// two separators (16 each) and the footer (28), plus 4 newlines = 124 chars.
// Keeping the conversation body at 1,870 chars leaves the whole content at
// 1,994 chars or less, safely inside the 2,000-char TextContainer upgrade cap.
export const MAX_CONVERSATION_CHARS = 1870
export const OLDER_MESSAGES_NOTE = '… 이전 메시지 더 있음'

/** One compact line per message: `[HH:mm] 보낸사람: 내용`. */
export function formatMessageLine(message: Message): string {
  const time = message.time ? formatTime(message.time) : ''
  const sender = replaceEmojis((message.sender ?? '').trim())
  const text = replaceEmojis(message.text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
  const body = text || '(내용 없음)'
  const prefix = [time ? `[${time}]` : '', sender].filter(Boolean).join(' ')
  return prefix ? `${prefix}: ${body}` : body
}

function lineLength(value: string): number {
  return Array.from(value).length
}

/**
 * Returns the whole conversation as a single page (no `1/3, 2/3` pagination).
 * Lines are compact (`[HH:mm] sender: text`) and newest-first, so the top of the
 * TextContainer shows the latest message and the firmware scrolls to older ones.
 * Messages beyond the G2 TextContainer safety cap are dropped from the bottom
 * and marked with a short note.
 */
export function buildConversationPages(room: Room): string[] {
  const messages = (room.messages ?? [])
    .map((message, index) => ({ message, index }))
    .sort((a, b) => (a.message.time ?? 0) - (b.message.time ?? 0) || a.index - b.index)
    .map((entry) => entry.message)
  if (messages.length === 0) return ['아직 표시할 메시지가 없습니다.']

  const noteLength = lineLength(OLDER_MESSAGES_NOTE)
  const lines: string[] = []
  let chars = 0
  let hiddenCount = 0

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const line = formatMessageLine(messages[i])
    const sepLength = lines.length > 0 ? 1 : 0
    // Reserve room for the "older messages" note when older messages remain.
    const noteReserve = i > 0 ? 1 + noteLength : 0
    if (chars + sepLength + lineLength(line) + noteReserve > MAX_CONVERSATION_CHARS) {
      hiddenCount = i + 1
      break
    }
    lines.push(line)
    chars += sepLength + lineLength(line)
  }

  if (lines.length === 0) {
    // Even the newest message alone is longer than the cap: truncate it.
    const newest = formatMessageLine(messages[messages.length - 1])
    const budget = messages.length > 1 ? MAX_CONVERSATION_CHARS - (1 + noteLength) : MAX_CONVERSATION_CHARS
    lines.push(limitChars(newest, budget))
    hiddenCount = messages.length - 1
  }

  if (hiddenCount > 0) lines.push(OLDER_MESSAGES_NOTE)
  return [lines.join('\n')]
}
