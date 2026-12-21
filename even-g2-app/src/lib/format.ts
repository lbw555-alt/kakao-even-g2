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

// The 576x288 text container fits about 10 lines; leave room for the room
// header, separators and footer hint added by the glasses controller.
const MAX_LINES_PER_PAGE = 6
const MAX_CHARS_PER_PAGE = 240

function messageLines(message: Message): string[] {
  const time = message.time ? formatTime(message.time) : ''
  const senderRaw = (message.sender ?? '').trim()
  const sender = replaceEmojis(senderRaw)
  const meta = [time ? `[${time}]` : '', sender].filter(Boolean).join(' ')
  const textLines = replaceEmojis(message.text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (textLines.length === 0) textLines.push('(내용 없음)')
  return meta ? [meta, ...textLines] : textLines
}

/**
 * Split a room's messages into pages, newest page first (page 0 = latest).
 * Each page is plain text ready for a 576x288 TextContainer.
 */
export function buildConversationPages(room: Room): string[] {
  const messages = [...(room.messages ?? [])].sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
  if (messages.length === 0) return ['아직 표시할 메시지가 없습니다.']

  const chronological: string[] = []
  let current: string[] = []
  let lines = 0
  let chars = 0

  const flush = () => {
    if (current.length > 0) {
      chronological.push(current.join('\n'))
      current = []
      lines = 0
      chars = 0
    }
  }

  for (const message of messages) {
    const mlines = messageLines(message)
    const mchars = mlines.reduce((sum, line) => sum + line.length, 0) + 1
    const wouldOverflow =
      current.length > 0 && (lines + mlines.length > MAX_LINES_PER_PAGE || chars + mchars > MAX_CHARS_PER_PAGE)
    if (wouldOverflow) flush()
    current.push(...mlines, '')
    lines += mlines.length + 1
    chars += mchars
  }
  flush()

  // newest page first so opening a room shows the latest messages
  return chronological.reverse()
}
