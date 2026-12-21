/** Shared protocol types for glasses app <-> relay server <-> android bridge. */

export const DEFAULT_SERVER_URL = 'https://kakao-even-g2-relay.onrender.com'
export const STORAGE_KEYS = {
  serverUrl: 'kakaoServerUrl',
  accessKey: 'kakaoAccessKey',
  contentPass: 'kakaoContentPass',
  cursor: 'kakaoCursor',
  stateVersion: 'kakaoStateVersion',
  epoch: 'kakaoEpoch',
  clearedUpTo: 'kakaoClearedUpTo',
} as const

export const QUICK_REPLIES = ['네', '오케이', '지금 확인할게요', '나중에 연락할게요', '고마워요'] as const
export const MENU_VOICE = '음성 답장'
export const MENU_BACK = '목록으로'

export const MAX_RECORDING_BYTES = 60 * 16_000 * 2 // 60 s, 16 kHz mono s16le
export const PCM_SAMPLE_RATE = 16_000

export interface Message {
  sender?: string
  text: string
  time?: number
}

export interface Room {
  /** stable normalized room name (same value the bridge uses to find the RemoteInput) */
  id: string
  name: string
  memberCount?: number | null
  unread?: number
  updatedAt?: number
  canReply?: boolean
  messages: Message[]
}

export interface StatePayload {
  v: 1
  updatedAt?: number
  rooms: Room[]
}

export interface StateEnvelope {
  version: number
  blob: string
  updatedAt?: number
  receivedAt?: number
}

export interface RelayEvent {
  seq: number
  type: string
  cmdId?: string | null
  ok?: boolean | null
  text?: string
  error?: string
}

export interface GlassesPollResponse {
  ok: boolean
  /** Random id for the relay process; a change means server state/sequence reset. */
  epoch?: string
  state: StateEnvelope | null
  events: RelayEvent[]
  nextCursor: number
  bridgeOnline: boolean
  bridgeLastSeen?: number | null
  serverTime: number
}

export interface CmdResponse {
  ok: boolean
  cmdId: string
  seq: number
  createdAt: number
}

export interface RelayStatus {
  ok: boolean
  epoch?: string
  bridgeOnline: boolean
  bridgeLastSeen?: number | null
  glassesOnline?: boolean
  glassesLastSeen?: number | null
  stateVersion?: number
  hasState?: boolean
  serverTime: number
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Defensive parser for the decrypted state plaintext. Drops unknown fields. */
export function parseStatePayload(json: string): StatePayload {
  const raw = JSON.parse(json) as Record<string, unknown>
  if (!raw || typeof raw !== 'object') throw new Error('상태 형식이 잘못되었습니다')
  const rawRooms = Array.isArray(raw.rooms) ? raw.rooms : []
  const rooms: Room[] = []
  for (const item of rawRooms) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const name = asString(r.name).trim()
    if (!name) continue
    const id = asString(r.id, name).trim() || name
    const messages: Message[] = []
    if (Array.isArray(r.messages)) {
      for (const m of r.messages) {
        if (!m || typeof m !== 'object') continue
        const mm = m as Record<string, unknown>
        messages.push({
          sender: typeof mm.sender === 'string' ? mm.sender : undefined,
          text: asString(mm.text),
          time: asNumber(mm.time),
        })
      }
    }
    rooms.push({
      id,
      name,
      memberCount: typeof r.memberCount === 'number' ? r.memberCount : null,
      unread: asNumber(r.unread) ?? 0,
      updatedAt: asNumber(r.updatedAt) ?? 0,
      canReply: r.canReply === undefined ? true : Boolean(r.canReply),
      messages,
    })
  }
  return {
    v: 1,
    updatedAt: asNumber(raw.updatedAt),
    rooms,
  }
}

export interface Settings {
  serverUrl: string
  accessKey: string
  contentPass: string
}

export function validateSettings(settings: Settings): { ok: boolean; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  let url: URL | null = null
  try {
    url = new URL(settings.serverUrl.trim())
  } catch {
    errors.serverUrl = '서버 주소를 https://… 형식으로 입력하세요.'
  }
  if (url) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      errors.serverUrl = 'http(s) 주소만 사용할 수 있습니다.'
    } else if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      errors.serverUrl = '실제 배포 서버는 https:// 주소를 사용하세요.'
    }
  }
  if (settings.accessKey.trim().length < 12) {
    errors.accessKey = '서버 비밀번호는 12자 이상이어야 합니다.'
  }
  if (settings.contentPass.length < 8) {
    errors.contentPass = '내용 암호는 8자 이상이어야 합니다.'
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

export function isSettingsComplete(settings: Settings): boolean {
  return validateSettings(settings).ok
}
