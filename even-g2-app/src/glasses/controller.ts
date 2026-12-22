import {
  AudioInputSource,
  CreateStartUpPageContainer,
  EventSourceType,
  OsEventTypeList,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { replaceEmojis } from '../lib/emoji'
import { RelayClient, RelayError } from '../lib/api'
import { bytesToBase64, decryptText, encryptText } from '../lib/crypto'
import {
  buildConversationPages,
  formatRoomHeader,
  formatRoomItem,
  formatTimeSeconds,
  limitChars,
  sanitizeDisplayText,
  sortRooms,
  textWidthPx,
  truncateToWidth,
  wrapTextToLines,
  WRAP_WIDTH,
} from '../lib/format'
import {
  MENU_BACK,
  MENU_VOICE,
  MAX_RECORDING_BYTES,
  PCM_SAMPLE_RATE,
  QUICK_REPLIES,
  isSettingsComplete,
  parseStatePayload,
  type RelayEvent,
  type Room,
  type Settings,
} from '../lib/protocol'
import {
  loadCursor,
  loadHiddenRooms,
  saveCursor,
  saveEpoch,
  saveHiddenRooms,
  type HiddenRoomsMap,
  type StorageBackend,
} from '../lib/storage'

type Screen =
  | 'loading'
  | 'setup'
  | 'list'
  | 'confirm_hide'
  | 'room'
  | 'menu'
  | 'recording'
  | 'stt_wait'
  | 'stt_confirm'
  | 'sending'
  | 'result'
  | 'error'

/**
 * Every screen uses the same fixed two-container layout (as in the G2 call
 * assistant): a transparent capture layer `evt` (containerID 1, isEventCapture
 * 1, content ' ') that receives every tap/swipe, and the visible `main`
 * (containerID 2, isEventCapture 0, zOrderIndex 2) written in place with
 * textContainerUpgrade. createStartUpPageContainer runs once and the container
 * structure is never rebuilt, so changing screens (list ↔ room ↔ menu) can
 * never stall on rebuildPageContainer. Because `evt` holds only a space, the
 * firmware never scrolls it and every swipe arrives as a clean SCROLL event.
 */

export interface ControllerStatusSnapshot {
  screen: Screen
  roomsCount: number
  currentRoomName: string | null
  bridgeOnline: boolean
  lastPollAt: number | null
  lastError: string | null
  pendingKind: 'send' | 'stt' | null
  recording: boolean
}

export interface GlassesControllerOptions {
  bridge: EvenAppBridge
  store: StorageBackend
  settings: Settings
  onStatus?: (snapshot: ControllerStatusSnapshot) => void
}

const ROOM_PAGE_FOOTER = '탭: 답장메뉴 · 링 길게: 음성 · 두 번: 목록'
const ROOM_PAGE_SEPARATOR = '────────────────'
const CONFIRM_HIDE_HEADER = '이 대화방을 목록에서 삭제할까요?'
const CONFIRM_HIDE_FOOTER = '위아래: 선택 · 탭: 확인 · 두 번: 취소'
// Default cursor 0 = '아니요' so an accidental tap never deletes the room.
const CONFIRM_HIDE_CHOICES = ['아니요', '네'] as const
// Rapid swipes in the same direction within this window accelerate the list cursor: 1 → 2 → 3 rows.
const LIST_SCROLL_ACCEL_WINDOW_MS = 350
const LIST_SCROLL_MAX_STEP = 3
// Even Hub SDK 0.0.16 limits: create/rebuild text containers accept at most
// 1,000 characters; textContainerUpgrade accepts at most 2,000.
const MAX_REBUILD_TEXT_CHARS = 1000
const MAX_UPGRADE_TEXT_CHARS = 2000

// Fixed two-container layout: `evt` is the only input-capturing container and
// holds nothing but a space, so the firmware never scrolls or bounces it.
const CAPTURE_CONTAINER_ID = 1
const CAPTURE_CONTAINER_NAME = 'evt'
const MAIN_CONTAINER_ID = 2
const MAIN_CONTAINER_NAME = 'main'

// G2 fits 10 lines (568×280 px, 27 px/line): header + separator + rows.
const LIST_ROWS = 7
const MENU_ROWS = 7
const MAX_LIST_ROOMS = 30

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Slice by UTF-16 length without cutting a surrogate pair in half. */
function safeSlice(value: string, max: number): string {
  if (value.length <= max) return value
  let end = max
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return value.slice(0, end)
}

/**
 * Fit any screen text to the G2 TextContainer: wrap every line to the 560 px
 * text width and keep at most 10 display lines (the screen is 10 lines tall),
 * marking the last kept line with '…' when anything had to be dropped.
 */
function fitScreenLines(content: string, maxLines = 10): string {
  const lines: string[] = []
  for (const raw of content.split('\n')) {
    if (raw.length === 0) {
      lines.push('')
      continue
    }
    lines.push(...wrapTextToLines(raw, WRAP_WIDTH))
  }
  if (lines.length <= maxLines) return lines.join('\n')
  const kept = lines.slice(0, maxLines)
  kept[maxLines - 1] = truncateToWidth(`${kept[maxLines - 1]}…`, WRAP_WIDTH)
  return kept.join('\n')
}

export class GlassesController {
  private readonly bridge: EvenAppBridge
  private readonly store: StorageBackend
  private readonly onStatus?: (snapshot: ControllerStatusSnapshot) => void

  private settings: Settings
  private client: RelayClient

  private screen: Screen = 'loading'
  private rooms: Room[] = []
  private currentRoomId: string | null = null
  private pages: string[] = []
  private pageIndex = 0
  private menuItems: string[] = []
  private listIndex = 0
  private menuIndex = 0
  private sttText = ''
  private resultMessage = ''
  private resultBackScreen: Screen = 'room'
  private lastError: string | null = null

  private confirmHideRoomId: string | null = null
  private confirmHideIndex = 0
  private listScrollDir = 0
  private listScrollLastAt = 0
  private listScrollStreak = 0

  private pending: { cmdId: string; kind: 'send' | 'stt'; text?: string; roomId?: string } | null = null
  private recording: { chunks: Uint8Array[]; bytes: number; via: 'ring' | 'tap' } | null = null
  private stoppingRecording = false

  private running = false
  private started = false
  private unsubscribeHub: (() => void) | null = null
  private pollAbort: AbortController | null = null
  private cursor = 0
  private stateVersion = 0
  private epoch: string | null = null
  private hiddenRooms: HiddenRoomsMap = {}
  private bridgeOnline = false
  private lastPollAt: number | null = null

  private pageCreated = false
  private lastRenderedContent: string | null = null
  private renderScheduled = false
  private renderQueued = false
  private renderRequested = false
  private bridgeChain: Promise<unknown> = Promise.resolve()
  private eventChain: Promise<void> = Promise.resolve()

  constructor(options: GlassesControllerOptions) {
    this.bridge = options.bridge
    this.store = options.store
    this.settings = options.settings
    this.onStatus = options.onStatus
    this.client = new RelayClient(this.settings.serverUrl, this.settings.accessKey)
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.unsubscribeHub = this.bridge.onEvenHubEvent((event) => this.onEvenHubEvent(event))
    const saved = await loadCursor(this.store).catch(() => ({ cursor: 0, stateVersion: 0, epoch: '' }))
    this.cursor = saved.cursor
    this.hiddenRooms = await loadHiddenRooms(this.store).catch(() => ({}))
    // Rooms live only in memory, so after a restart the list is empty even when
    // the saved stateVersion matches the server's. Always start at 0 so the first
    // poll returns the current state blob instead of leaving the screen on 'loading'.
    this.stateVersion = 0
    this.epoch = saved.epoch || null

    if (!isSettingsComplete(this.settings)) {
      this.screen = 'setup'
      this.lastError = null
      await this.renderNow()
      this.emitStatus()
      return
    }

    this.screen = 'loading'
    await this.renderNow()
    this.beginPolling()
    this.emitStatus()
  }

  async applySettings(next: Settings): Promise<void> {
    this.stopPolling()
    await this.cancelRecording(false)
    this.settings = next
    this.client = new RelayClient(next.serverUrl, next.accessKey)
    this.rooms = []
    this.currentRoomId = null
    this.pages = []
    this.pageIndex = 0
    this.menuItems = []
    this.listIndex = 0
    this.menuIndex = 0
    this.confirmHideRoomId = null
    this.confirmHideIndex = 0
    this.resetListScrollStreak()
    this.pending = null
    this.cursor = 0
    this.stateVersion = 0
    this.epoch = null
    this.hiddenRooms = {}
    this.lastError = null
    this.bridgeOnline = false
    await saveCursor(this.store, 0, 0, '').catch(() => undefined)
    await saveHiddenRooms(this.store, {}).catch(() => undefined)

    if (!isSettingsComplete(next)) {
      this.screen = 'setup'
      await this.renderNow()
      this.emitStatus()
      return
    }
    this.screen = 'loading'
    await this.renderNow()
    this.beginPolling()
    this.emitStatus()
  }

  stop(): void {
    this.running = false
    this.started = false
    this.stopPolling()
    if (this.recording) {
      this.recording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
    if (this.unsubscribeHub) {
      this.unsubscribeHub()
      this.unsubscribeHub = null
    }
    this.renderScheduled = false
  }

  private stopPolling(): void {
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = null
    }
  }

  private beginPolling(): void {
    this.running = true
    this.pollAbort = new AbortController()
    const signal = this.pollAbort.signal
    void this.pollLoop(signal)
  }

  getStatus(): ControllerStatusSnapshot {
    const room = this.getCurrentRoom()
    return {
      screen: this.screen,
      roomsCount: this.visibleRooms().length,
      currentRoomName: room ? room.name : null,
      bridgeOnline: this.bridgeOnline,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      pendingKind: this.pending ? this.pending.kind : null,
      recording: this.recording !== null,
    }
  }

  private emitStatus(): void {
    this.onStatus?.(this.getStatus())
  }

  // ------------------------------------------------------------------ networking

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (this.running && !signal.aborted) {
      try {
        const res = await this.client.pollGlasses({
          cursor: this.cursor,
          stateVersion: this.stateVersion,
          waitMs: 25_000,
          signal,
        })
        if (signal.aborted) break
        // Free hosting sleeps/restarts: a new process epoch means the server's
        // sequence and state counters restarted, so reset cursors and re-poll.
        if (res.epoch && this.epoch && res.epoch !== this.epoch) {
          this.epoch = res.epoch
          this.cursor = 0
          this.stateVersion = 0
          this.lastPollAt = Date.now()
          this.lastError = null
          this.bridgeOnline = Boolean(res.bridgeOnline)
          await saveCursor(this.store, 0, 0, this.epoch).catch(() => undefined)
          this.emitStatus()
          continue
        }
        if (res.epoch && !this.epoch) {
          this.epoch = res.epoch
          await saveEpoch(this.store, this.epoch).catch(() => undefined)
        }

        this.lastPollAt = Date.now()
        this.lastError = null
        this.bridgeOnline = Boolean(res.bridgeOnline)
        this.emitStatus()

        if (res.nextCursor !== this.cursor) {
          this.cursor = res.nextCursor
          void saveCursor(this.store, this.cursor, this.stateVersion).catch(() => undefined)
        }
        if (res.state && res.state.version > this.stateVersion) {
          this.stateVersion = res.state.version
          void saveCursor(this.store, this.cursor, this.stateVersion).catch(() => undefined)
          await this.applyStateBlob(res.state.blob)
        }
        for (const event of res.events ?? []) {
          await this.handleRelayEvent(event)
        }
      } catch (err) {
        if (!this.running || signal.aborted) break
        if (err instanceof RelayError && err.code === 'network') {
          this.lastError = err.message
        } else {
          this.lastError = (err as Error)?.message ?? '연결 오류'
        }
        this.bridgeOnline = false
        this.emitStatus()
        await abortableSleep(err instanceof RelayError && err.status === 401 ? 5000 : 2500, signal)
      }
    }
  }

  private async applyStateBlob(blob: string): Promise<void> {
    try {
      const plain = await decryptText(blob, this.settings.contentPass)
      const payload = parseStatePayload(plain)
      this.rooms = sortRooms(payload.rooms)
      this.listIndex = this.clampListIndex(this.listIndex)
      if (this.currentRoomId && !this.rooms.some((r) => r.id === this.currentRoomId)) {
        this.currentRoomId = null
        if (this.screen === 'room' || this.screen === 'menu' || this.screen === 'stt_confirm') {
          this.screen = 'list'
        }
      }
      if (
        this.screen === 'confirm_hide' &&
        (!this.confirmHideRoomId || !this.rooms.some((r) => r.id === this.confirmHideRoomId))
      ) {
        this.confirmHideRoomId = null
        this.confirmHideIndex = 0
        this.screen = 'list'
      }
      const room = this.getCurrentRoom()
      if (room) this.pages = buildConversationPages(this.unreadRoom(room))
      if (this.pages.length > 0) this.pageIndex = Math.min(this.pageIndex, this.pages.length - 1)
      if (
        this.screen === 'list' ||
        this.screen === 'confirm_hide' ||
        this.screen === 'room' ||
        this.screen === 'menu' ||
        this.screen === 'loading' ||
        this.screen === 'error'
      ) {
        if (this.screen === 'loading' || this.screen === 'error') this.screen = 'list'
        this.scheduleRender()
      }
      this.emitStatus()
    } catch (err) {
      this.lastError = (err as Error)?.message ?? '상태를 해독하지 못했습니다.'
      if (this.screen !== 'stt_confirm' && this.screen !== 'sending' && this.screen !== 'result') {
        this.screen = 'error'
        this.scheduleRender()
      }
      this.emitStatus()
    }
  }

  private async handleRelayEvent(event: RelayEvent): Promise<void> {
    if (!this.pending || event.cmdId !== this.pending.cmdId) return
    const current = this.pending
    if (current.kind === 'send' && event.type === 'send_result') {
      this.pending = null
      if (event.ok) {
        const room = this.rooms.find((r) => r.id === current.roomId)
        if (room && current.text) {
          room.messages = [...room.messages, { sender: '나', text: current.text, time: Date.now() }]
          room.updatedAt = Date.now()
          this.rooms = sortRooms(this.rooms)
          this.pages = buildConversationPages(room)
          this.pageIndex = 0
        }
        this.showResult(`전송됨\n\n${limitChars(current.text ?? '', 120)}`, 'room')
      } else {
        this.showResult(`전송 실패\n\n사유: ${this.describeBridgeError(event.error)}`, 'room')
      }
      return
    }
    if (current.kind === 'stt' && event.type === 'stt_result') {
      this.pending = null
      if (event.ok && event.text && event.text.trim()) {
        this.sttText = event.text.trim()
        this.screen = 'stt_confirm'
        this.scheduleRender()
        this.emitStatus()
      } else {
        this.showResult(`음성 인식 실패\n\n사유: ${this.describeBridgeError(event.error)}`, 'room')
      }
    }
  }

  private describeBridgeError(error?: string): string {
    switch (error) {
      case 'no_remote_input':
        return '이 알림에는 답장 기능이 없습니다.'
      case 'room_not_found':
        return '대화방을 찾을 수 없습니다.'
      case 'decrypt_failed':
        return '내용 암호가 태블릿과 다릅니다.'
      case 'stt_unavailable':
        return '태블릿 음성 인식을 사용할 수 없습니다.'
      case 'stt_no_result':
        return '말소리를 인식하지 못했습니다.'
      case 'stt_failed':
      case 'stt_timeout':
        return '음성 인식에 실패했습니다.'
      case 'stt_permission':
        return '태블릿 앱의 마이크 권한이 없습니다.'
      case 'send_failed':
        return '카카오톡에 답장을 보내지 못했습니다.'
      default:
        return error ? error : '알 수 없는 오류'
    }
  }

  // ------------------------------------------------------------------ events

  private onEvenHubEvent(event: EvenHubEvent): void {
    // Audio frames must be consumed synchronously so no PCM chunk is lost.
    if (event.audioEvent) this.onAudioChunk(event.audioEvent.audioPcm)
    if (event.audioEvent && !event.sysEvent && !event.textEvent && !event.listEvent) return
    this.eventChain = this.eventChain
      .then(() => this.handleHubEvent(event))
      .catch((err) => {
        console.error('[kakao] event handling error', err)
      })
  }

  private async handleHubEvent(event: EvenHubEvent): Promise<void> {
    if (event.menuItemClickEvent) return
    const sys = event.sysEvent
    const sysType = sys ? (sys.eventType ?? OsEventTypeList.CLICK_EVENT) : null
    const sysSource = sys?.eventSource
    const textType = event.textEvent ? (event.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null

    if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      this.cleanupOnExit()
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      // A long-press release can be lost while backgrounded: reset recording state.
      if (this.recording) await this.cancelRecording(true)
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      this.scheduleRender()
      return
    }
    // Even G2 delivers taps and double taps on a capturing TextContainer (`evt`
    // or `main`, isEventCapture 1) through `textEvent` as well as `sysEvent`.
    // Checking only `sysType` made the cursor list ignore every tap (v0.3.3).
    if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await this.handleDoubleClick()
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_EVENT || textType === OsEventTypeList.LONG_PRESS_EVENT) {
      // Tap-then-long-press starts (SDK 0.0.14+). Only the R1 ring triggers an action:
      // in the room list it opens the delete confirmation screen (v0.3.7); on the
      // confirmation screen it is ignored; inside a room (or its reply menu) it
      // starts the voice reply recording.
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) {
        if (this.screen === 'list') {
          this.showConfirmHide()
          return
        }
        if (this.screen === 'confirm_hide') return
        await this.startRecording('ring')
      }
      return
    }
    if (
      sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT ||
      textType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT
    ) {
      // Only end the voice recording when one is actually in progress (never on the list/confirm screens).
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING && this.recording) {
        await this.finishRecording()
      }
      return
    }
    if (event.listEvent) {
      const index = event.listEvent.currentSelectItemIndex ?? 0
      await this.handleListSelect(index, event.listEvent.currentSelectItemName)
      return
    }
    // R1 ring swipes arrive through `sysEvent` (TOUCH_EVENT_FROM_RING); temple swipes
    // on the capture container arrive through `textEvent`. Watch both so a ring
    // swipe is never dropped (v0.3.7), and handle once when both are present.
    if (sysType === OsEventTypeList.SCROLL_TOP_EVENT || textType === OsEventTypeList.SCROLL_TOP_EVENT) {
      this.handleScroll(-1) // SCROLL_TOP: cursor/page up (previous, newer page)
      return
    }
    if (sysType === OsEventTypeList.SCROLL_BOTTOM_EVENT || textType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      this.handleScroll(1) // SCROLL_BOTTOM: cursor/page down (next, older page)
      return
    }
    if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
      await this.handleClick()
    }
  }

  private async handleDoubleClick(): Promise<void> {
    if (this.recording) {
      await this.cancelRecording(true)
      return
    }
    switch (this.screen) {
      case 'list':
        // Root-level exit: show the OS confirmation dialog; cleanup happens on SYSTEM_EXIT_EVENT.
        await this.serialize(() => this.bridge.shutDownPageContainer(1))
        return
      case 'room':
        // Double tap in the conversation view goes back to the room list.
        // Read rooms and their messages stay in the list so the user can reply later.
        this.returnToList()
        return
      case 'stt_confirm':
        this.screen = 'room'
        this.scheduleRender()
        return
      case 'menu':
        this.screen = 'room'
        this.scheduleRender()
        return
      case 'confirm_hide':
        // Double tap cancels the delete confirmation without hiding the room.
        this.cancelConfirmHide()
        return
      case 'result':
        if (this.resultBackScreen === 'room' && this.getCurrentRoom()) {
          this.screen = 'room'
          this.scheduleRender()
        } else {
          this.returnToList()
        }
        return
      case 'setup':
      case 'error':
        await this.serialize(() => this.bridge.shutDownPageContainer(1))
        return
      default:
        return
    }
  }

  private async handleClick(): Promise<void> {
    switch (this.screen) {
      case 'list': {
        const rooms = this.listRooms()
        if (rooms.length === 0) {
          // empty-state text screen: tap refreshes the view (polling keeps running)
          this.scheduleRender()
          return
        }
        // One tap opens the room under the ▶ cursor.
        const idx = this.clampListIndex(this.listIndex)
        const room = rooms[idx]
        if (room) this.openRoom(room)
        return
      }
      case 'room': {
        if (this.recording) {
          if (this.recording.via === 'tap') await this.finishRecording()
          return
        }
        this.openMenu()
        return
      }
      case 'menu': {
        const items = this.currentMenuItems()
        const idx = Math.min(items.length - 1, Math.max(0, this.menuIndex))
        await this.activateMenuItem(items[idx] ?? '')
        return
      }
      case 'confirm_hide':
        await this.resolveConfirmHide()
        return
      case 'recording':
        if (this.recording?.via === 'tap') await this.finishRecording()
        return
      case 'stt_confirm':
        await this.sendCurrentText()
        return
      case 'result':
        if (this.resultBackScreen === 'room' && this.getCurrentRoom()) {
          this.screen = 'room'
          this.scheduleRender()
        } else {
          this.returnToList()
        }
        return
      default:
        return
    }
  }

  /** Kept for compatibility: a ListContainer's listEvent selects the same item. */
  private async handleListSelect(index: number, itemName?: string): Promise<void> {
    if (this.screen === 'list') {
      const visible = this.listRooms()
      let room: Room | undefined = visible[index]
      if (!room && itemName) room = visible.find((r) => formatRoomItem(r) === itemName)
      if (!room) return
      this.openRoom(room)
      return
    }
    if (this.screen === 'menu') {
      if (!this.getCurrentRoom()) {
        this.returnToList()
        return
      }
      const items = this.currentMenuItems()
      const selected = items[index] ?? itemName ?? ''
      if (index >= 0 && index < items.length) this.menuIndex = index
      await this.activateMenuItem(selected)
    }
  }

  private openMenu(): void {
    this.menuItems = [...QUICK_REPLIES, MENU_VOICE, MENU_BACK]
    this.menuIndex = 0
    this.screen = 'menu'
    this.scheduleRender()
  }

  private async activateMenuItem(selected: string): Promise<void> {
    if (!this.getCurrentRoom()) {
      this.returnToList()
      return
    }
    if (!selected) return
    if (selected === MENU_BACK) {
      this.screen = 'room'
      this.scheduleRender()
      return
    }
    if (selected === MENU_VOICE) {
      await this.startRecording('tap')
      return
    }
    await this.sendText(selected)
  }

  private currentMenuItems(): string[] {
    if (this.menuItems.length === 0) this.menuItems = [...QUICK_REPLIES, MENU_VOICE, MENU_BACK]
    return this.menuItems
  }

  private handleScroll(delta: number): void {
    if (this.screen === 'list') {
      const rooms = this.listRooms()
      if (rooms.length === 0) return
      const current = this.clampListIndex(this.listIndex)
      if ((delta < 0 && current === 0) || (delta > 0 && current === rooms.length - 1)) return
      // Rapid same-direction swipes on the list accelerate: 1 → 2 → 3 rows (v0.3.7).
      const step = this.advanceListScroll(delta)
      const next = Math.min(rooms.length - 1, Math.max(0, current + delta * step))
      this.listIndex = next
      this.scheduleRender()
      return
    }
    if (this.screen === 'confirm_hide') {
      // Only two choices: 0 (아니요) ↔ 1 (네); always one step.
      this.resetListScrollStreak()
      const next = Math.min(1, Math.max(0, this.confirmHideIndex + delta))
      if (next === this.confirmHideIndex) return
      this.confirmHideIndex = next
      this.scheduleRender()
      return
    }
    // Other screens always move one step.
    this.resetListScrollStreak()
    if (this.screen === 'menu') {
      const items = this.currentMenuItems()
      if (items.length === 0) return
      const next = Math.min(items.length - 1, Math.max(0, this.menuIndex + delta))
      if (next === this.menuIndex) return
      this.menuIndex = next
      this.scheduleRender()
      return
    }
    // Room: one page per G2 screen (6 body lines). Page 0 is the newest, so
    // delta -1 (SCROLL_TOP) goes to the previous/newer page and +1
    // (SCROLL_BOTTOM) to the next/older page.
    if (this.screen !== 'room' || this.pages.length <= 1) return
    const next = Math.min(this.pages.length - 1, Math.max(0, this.pageIndex + delta))
    if (next === this.pageIndex) return
    this.pageIndex = next
    this.scheduleRender()
  }

  private openRoom(room: Room): void {
    const idx = this.listRooms().findIndex((r) => r.id === room.id)
    if (idx >= 0) this.listIndex = idx
    this.confirmHideRoomId = null
    this.confirmHideIndex = 0
    this.resetListScrollStreak()
    this.currentRoomId = room.id
    this.pages = buildConversationPages(this.unreadRoom(room))
    this.pageIndex = 0
    this.screen = 'room'
    this.scheduleRender()
    this.emitStatus()
  }

  // ------------------------------------------------------------------ actions

  private async sendCurrentText(): Promise<void> {
    if (!this.sttText.trim()) return
    await this.sendText(this.sttText)
  }

  private async sendText(text: string): Promise<void> {
    const room = this.getCurrentRoom()
    if (!room) return
    if (!isSettingsComplete(this.settings)) {
      this.showResult('설정이 필요합니다.\n휴대폰 Even 앱에서 입력하세요.', 'room')
      return
    }
    this.screen = 'sending'
    this.resultMessage = '전송 중...'
    this.scheduleRender()
    try {
      const blob = await encryptText(
        JSON.stringify({ roomId: room.id, roomName: room.name, text }),
        this.settings.contentPass,
      )
      const res = await this.client.postCmd('send', blob)
      this.pending = { cmdId: res.cmdId, kind: 'send', text, roomId: room.id }
      this.resultMessage = '전송 중...\n\n태블릿의 응답을 기다립니다.'
      this.scheduleRender()
      this.emitStatus()
    } catch (err) {
      this.showResult(`전송 실패\n\n${(err as Error).message}`, 'room')
    }
  }

  private async startRecording(via: 'ring' | 'tap'): Promise<void> {
    if (this.recording || !this.pageCreated) return
    if (this.screen !== 'room' && this.screen !== 'menu') return
    if (!this.getCurrentRoom()) return
    this.recording = { chunks: [], bytes: 0, via }
    this.screen = 'recording'
    this.scheduleRender()
    this.emitStatus()
    try {
      const ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      if (!ok) {
        this.recording = null
        this.showResult('마이크를 열 수 없습니다.\n안경 연결 상태를 확인하세요.', 'room')
      }
    } catch {
      this.recording = null
      this.showResult('마이크를 열 수 없습니다.', 'room')
    }
  }

  private onAudioChunk(pcm: Uint8Array): void {
    if (!this.recording) return
    if (!pcm || pcm.length === 0) return
    const copy = new Uint8Array(pcm.length)
    copy.set(pcm)
    this.recording.chunks.push(copy)
    this.recording.bytes += copy.length
    if (this.recording.bytes >= MAX_RECORDING_BYTES) {
      void this.finishRecording()
    }
  }

  private async finishRecording(): Promise<void> {
    if (!this.recording || this.stoppingRecording) return
    this.stoppingRecording = true
    const rec = this.recording
    this.recording = null
    try {
      await this.serialize(() => this.bridge.audioControl(false))
    } catch {
      /* ignore */
    }
    if (rec.bytes < PCM_SAMPLE_RATE * 2 * 0.2) {
      this.stoppingRecording = false
      this.showResult('녹음이 너무 짧습니다.\n링을 누른 채로 말해 주세요.', 'room')
      return
    }
    this.screen = 'stt_wait'
    this.scheduleRender()
    this.emitStatus()
    try {
      const pcm = concatBytes(rec.chunks)
      const payload = JSON.stringify({
        format: 'pcm_s16le',
        sampleRate: PCM_SAMPLE_RATE,
        channels: 1,
        audioBase64: bytesToBase64(pcm),
      })
      const blob = await encryptText(payload, this.settings.contentPass)
      const res = await this.client.postCmd('stt', blob)
      this.pending = { cmdId: res.cmdId, kind: 'stt' }
      this.emitStatus()
    } catch (err) {
      this.stoppingRecording = false
      this.showResult(`음성 인식 요청 실패\n\n${(err as Error).message}`, 'room')
      return
    }
    this.stoppingRecording = false
  }

  private async cancelRecording(renderAfter: boolean): Promise<void> {
    const had = this.recording !== null
    this.recording = null
    if (had) {
      try {
        await this.serialize(() => this.bridge.audioControl(false))
      } catch {
        /* ignore */
      }
    }
    if (renderAfter && this.screen === 'recording') {
      this.screen = 'room'
      this.scheduleRender()
    }
    this.emitStatus()
  }

  private showResult(message: string, backScreen: Screen): void {
    this.resultMessage = message
    this.resultBackScreen = backScreen
    this.screen = 'result'
    this.scheduleRender()
    this.emitStatus()
  }

  private cleanupOnExit(): void {
    this.running = false
    this.stopPolling()
    if (this.recording) {
      this.recording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
  }

  private getCurrentRoom(): Room | null {
    if (!this.currentRoomId) return null
    return this.rooms.find((r) => r.id === this.currentRoomId) ?? null
  }

  /**
   * A room as shown on the glasses. Reading a room no longer hides it or its
   * messages (v0.3.2), so the full conversation is always kept — including
   * when an older install still has a clearedUpTo entry in localStorage, which
   * is simply ignored.
   */
  private unreadRoom(room: Room): Room {
    return room
  }

  /**
   * Drop hidden-map entries whose room has received newer messages since it
   * was hidden (updatedAt > hiddenUpdatedAt), so the room shows up again.
   */
  private pruneStaleHiddenRooms(): boolean {
    let changed = false
    for (const room of this.rooms) {
      const hiddenAt = this.hiddenRooms[room.id]
      if (hiddenAt !== undefined && (room.updatedAt ?? 0) > hiddenAt) {
        delete this.hiddenRooms[room.id]
        changed = true
      }
    }
    return changed
  }

  private visibleRooms(): Room[] {
    if (this.pruneStaleHiddenRooms()) {
      void saveHiddenRooms(this.store, this.hiddenRooms).catch(() => undefined)
    }
    return this.rooms.filter((room) => this.hiddenRooms[room.id] === undefined)
  }

  /** Rooms shown in the cursor list (up to 30 rooms since v0.3.6). */
  private listRooms(): Room[] {
    return this.visibleRooms().slice(0, MAX_LIST_ROOMS)
  }

  /**
   * R1 ring long press on the list screen (v0.3.7): instead of hiding the room
   * right away, show a confirmation screen for the room under the ▶ cursor with
   * '아니요' selected by default. Confirming hides it exactly as before (v0.3.6):
   * the room comes back once a new message raises its updatedAt above the saved
   * hiddenUpdatedAt.
   */
  private showConfirmHide(): void {
    const rooms = this.listRooms()
    const idx = this.clampListIndex(this.listIndex)
    const room = rooms[idx]
    if (!room) return
    this.confirmHideRoomId = room.id
    this.confirmHideIndex = 0
    this.screen = 'confirm_hide'
    this.resetListScrollStreak()
    this.scheduleRender()
    this.emitStatus()
  }

  private getConfirmHideRoom(): Room | null {
    if (!this.confirmHideRoomId) return null
    return this.rooms.find((r) => r.id === this.confirmHideRoomId) ?? null
  }

  private cancelConfirmHide(): void {
    this.confirmHideRoomId = null
    this.confirmHideIndex = 0
    this.screen = 'list'
    this.resetListScrollStreak()
    this.scheduleRender()
    this.emitStatus()
  }

  private async resolveConfirmHide(): Promise<void> {
    const room = this.getConfirmHideRoom()
    const confirmed = this.confirmHideIndex === 1
    this.confirmHideRoomId = null
    this.confirmHideIndex = 0
    if (confirmed && room) this.hiddenRooms[room.id] = room.updatedAt ?? 0
    this.listIndex = this.clampListIndex(this.listIndex)
    this.screen = 'list'
    this.resetListScrollStreak()
    this.scheduleRender()
    this.emitStatus()
    if (confirmed && room) await saveHiddenRooms(this.store, this.hiddenRooms).catch(() => undefined)
  }

  /**
   * Track same-direction rappid swipes on the list: the 1st (or one after a
   * pause longer than 350 ms, or after a direction change) moves 1 row, the
   * 2nd within 350 ms moves 2, the 3rd and later within 350 ms move 3.
   */
  private advanceListScroll(delta: number): number {
    const now = Date.now()
    if (this.listScrollDir === delta && now - this.listScrollLastAt <= LIST_SCROLL_ACCEL_WINDOW_MS) {
      this.listScrollStreak += 1
    } else {
      this.listScrollDir = delta
      this.listScrollStreak = 1
    }
    this.listScrollLastAt = now
    return Math.min(LIST_SCROLL_MAX_STEP, this.listScrollStreak)
  }

  private resetListScrollStreak(): void {
    this.listScrollDir = 0
    this.listScrollLastAt = 0
    this.listScrollStreak = 0
  }

  private clampListIndex(index: number): number {
    const count = this.listRooms().length
    if (count === 0) return 0
    const clamped = Math.min(count - 1, Math.max(0, index))
    this.listIndex = clamped
    return clamped
  }

  /**
   * Leaving the current room (or its reply menu / result screen) for the room
   * list. Rooms and messages stay visible so the user can reply to a room
   * again later; nothing is marked read or hidden here.
   */
  private returnToList(): void {
    const currentIdx = this.currentRoomId
      ? this.listRooms().findIndex((r) => r.id === this.currentRoomId)
      : -1
    this.listIndex = currentIdx >= 0 ? currentIdx : this.clampListIndex(this.listIndex)
    this.confirmHideRoomId = null
    this.confirmHideIndex = 0
    this.resetListScrollStreak()
    this.screen = 'list'
    this.scheduleRender()
    this.emitStatus()
  }

  // ------------------------------------------------------------------ rendering

  private computePageSpec(): string {
    const room = this.getCurrentRoom()
    switch (this.screen) {
      case 'setup':
        return (
          '카카오톡 알림 설정이 필요합니다.\n\n' +
          '휴대폰의 Even 앱에서 이 앱 화면을 열어\n' +
          '서버 주소 · 서버 비밀번호 · 내용 암호를\n' +
          '입력하고 저장하세요.\n\n' +
          '저장하면 잠시 후 자동으로 연결됩니다.'
        )
      case 'loading':
        return '카카오톡 알림을 불러오는 중...\n\n태블릿 브리지 앱이 켜져 있는지 확인하세요.'
      case 'error':
        return `${this.lastError ?? '오류가 발생했습니다.'}\n\n두 번 탭: 종료`
      case 'list': {
        if (this.listRooms().length === 0) {
          return (
            '새 메시지가 없습니다.\n\n' +
            `태블릿 연결: ${this.bridgeOnline ? '켜짐' : '꺼져 있음'}\n\n` +
            '· 두 번 탭: 종료'
          )
        }
        return this.buildListContent()
      }
      case 'confirm_hide':
        return this.buildConfirmHideContent()
      case 'room': {
        if (!room) return '대화방을 찾을 수 없습니다.\n두 번 탭: 목록'
        if (this.pages.length === 0) {
          this.pages = buildConversationPages(this.unreadRoom(room))
        }
        if (this.pageIndex >= this.pages.length) this.pageIndex = Math.max(0, this.pages.length - 1)
        const pageText = this.pages[this.pageIndex] ?? this.pages[0] ?? ''
        const header = truncateToWidth(formatRoomHeader(room, this.pageIndex, this.pages.length), WRAP_WIDTH)
        const footer = truncateToWidth(ROOM_PAGE_FOOTER, WRAP_WIDTH)
        return `${header}\n${ROOM_PAGE_SEPARATOR}\n${pageText}\n${ROOM_PAGE_SEPARATOR}\n${footer}`
      }
      case 'menu': {
        if (!room) return '대화방을 찾을 수 없습니다.'
        return this.buildMenuContent(room)
      }
      case 'recording':
        return (
          '음성 답장 녹음 중...\n\n' +
          '링을 누른 채로 말하세요.\n' +
          '손을 떼면 받아쓰기를 시작합니다.\n\n' +
          '(최대 60초 · 두 번 탭: 취소)'
        )
      case 'stt_wait':
        return '음성 인식 중...\n\n태블릿에서 한국어 받아쓰기를 하고 있습니다.\n잠시만 기다려 주세요.'
      case 'stt_confirm':
        return (
          '이렇게 보낼까요?\n\n' +
          `「${limitChars(this.sttText, 220)}」\n\n` +
          '탭: 전송 · 두 번 탭: 취소'
        )
      case 'sending':
        return this.resultMessage || '전송 중...'
      case 'result':
        return `${this.resultMessage}\n\n탭: 돌아가기 · 두 번 탭: 목록`
      default:
        return '...'
    }
  }

  /** Room list as a ▶ cursor list (cursor layout: `evt` captures, `main` shows). */
  private buildListContent(): string {
    const rooms = this.listRooms()
    const idx = this.clampListIndex(this.listIndex)
    const total = rooms.length
    // Keep the cursor row inside a 7-row window centred on it.
    const maxStart = Math.max(0, total - LIST_ROWS)
    const start = Math.min(maxStart, Math.max(0, idx - Math.floor(LIST_ROWS / 2)))
    const header = truncateToWidth(`대화방 ${idx + 1}/${total} · 위아래: 이동 · 탭: 열기`, WRAP_WIDTH)
    const rows: string[] = []
    for (let offset = 0; offset < LIST_ROWS; offset += 1) {
      const room = rooms[start + offset]
      if (!room) break
      const prefix = start + offset === idx ? '▶ ' : '  '
      rows.push(prefix + truncateToWidth(formatRoomItem(room), WRAP_WIDTH - textWidthPx(prefix)))
    }
    return `${header}\n${ROOM_PAGE_SEPARATOR}\n${rows.join('\n')}`
  }

  /** Delete confirmation for the cursor room: room name + 아니요 / 네 (default 아니요). */
  private buildConfirmHideContent(): string {
    const target = this.getConfirmHideRoom()
    if (!target) return '대화방을 찾을 수 없습니다.\n\n두 번 탭: 목록'
    const name = replaceEmojis(sanitizeDisplayText(target.name ?? ''))
    const idx = Math.min(1, Math.max(0, this.confirmHideIndex))
    const rows = CONFIRM_HIDE_CHOICES.map((label, i) => `${i === idx ? '▶ ' : '  '}${label}`)
    return [
      CONFIRM_HIDE_HEADER,
      ROOM_PAGE_SEPARATOR,
      truncateToWidth(name, WRAP_WIDTH),
      '',
      ...rows,
      '',
      CONFIRM_HIDE_FOOTER,
    ].join('\n')
  }

  /** Reply menu as a ▶ cursor list; every row fits one line so nothing scrolls. */
  private buildMenuContent(room: Room): string {
    const items = this.currentMenuItems()
    const idx = Math.min(items.length - 1, Math.max(0, this.menuIndex))
    this.menuIndex = idx
    const maxStart = Math.max(0, items.length - MENU_ROWS)
    const start = Math.min(maxStart, Math.max(0, idx - Math.floor(MENU_ROWS / 2)))
    const header = truncateToWidth(`답장 보내기 · ${limitChars(room.name, 24)}`, WRAP_WIDTH)
    const rows: string[] = []
    for (let offset = 0; offset < MENU_ROWS; offset += 1) {
      const item = items[start + offset]
      if (!item) break
      const prefix = start + offset === idx ? '▶ ' : '  '
      rows.push(prefix + truncateToWidth(item, WRAP_WIDTH - textWidthPx(prefix)))
    }
    return `${header}\n${ROOM_PAGE_SEPARATOR}\n${rows.join('\n')}`
  }

  /**
   * The single fixed startup layout: transparent `evt` capture layer
   * (containerID 1, isEventCapture 1, zOrderIndex 1, content ' ') + visible
   * `main` (containerID 2, isEventCapture 0, zOrderIndex 2). Created once and
   * never rebuilt; every later screen is a textContainerUpgrade of `main`.
   */
  private buildCreateContainer(content: string): CreateStartUpPageContainer {
    return new CreateStartUpPageContainer({
      containerTotalNum: 2,
      textObject: [this.captureContainer(), this.mainContainer(content)],
    })
  }

  private captureContainer(): TextContainerProperty {
    return new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 0,
      containerID: CAPTURE_CONTAINER_ID,
      containerName: CAPTURE_CONTAINER_NAME,
      isEventCapture: 1,
      zOrderIndex: 1,
      content: ' ',
    })
  }

  private mainContainer(content: string): TextContainerProperty {
    return new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 4,
      containerID: MAIN_CONTAINER_ID,
      containerName: MAIN_CONTAINER_NAME,
      isEventCapture: 0,
      zOrderIndex: 2,
      content: safeSlice(content, MAX_REBUILD_TEXT_CHARS),
    })
  }

  private upgradeMainText(content: string): Promise<boolean> {
    return this.bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: MAIN_CONTAINER_ID,
        containerName: MAIN_CONTAINER_NAME,
        content: safeSlice(content, MAX_UPGRADE_TEXT_CHARS),
        contentOffset: 0,
        contentLength: 0,
      }),
    )
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.bridgeChain.then(task, task)
    this.bridgeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * Render on the next microtask (no debounce timer): the G2 reacts to swipes
   * and taps right away (v0.3.7). renderNow()/bridgeChain already coalesce
   * bursts of input into one render of the latest state.
   */
  private scheduleRender(): void {
    if (this.renderScheduled) return
    this.renderScheduled = true
    queueMicrotask(() => {
      this.renderScheduled = false
      void this.renderNow().catch((err) => console.error('[kakao] render error', err))
    })
  }

  private async renderNow(): Promise<void> {
    if (this.renderQueued) {
      this.renderRequested = true
      return
    }
    this.renderQueued = true
    try {
      do {
        this.renderRequested = false
        await this.renderOnce()
      } while (this.renderRequested)
    } finally {
      this.renderQueued = false
    }
  }

  private async renderOnce(): Promise<void> {
    const content = fitScreenLines(this.computePageSpec())
    await this.serialize(async () => {
      if (!this.pageCreated) {
        const result = await this.bridge.createStartUpPageContainer(this.buildCreateContainer(content))
        if (result !== StartUpPageCreateResult.success) {
          // Leave pageCreated false so the next render tries creating it again.
          console.error('[kakao] createStartUpPageContainer failed', result)
          return
        }
        this.pageCreated = true
        this.lastRenderedContent = content
        // createStartUpPageContainer accepts at most 1,000 chars per container.
        // Built pages stay below that; finish in place if one ever runs longer.
        if (content.length > MAX_REBUILD_TEXT_CHARS) {
          await this.upgradeMainText(content)
        }
        return
      }
      // Sending the very same text again only makes the firmware redraw, so
      // no-op renders are skipped.
      if (content === this.lastRenderedContent) return
      const ok = await this.upgradeMainText(content)
      if (ok) this.lastRenderedContent = content
    })
  }
}
/** Helper used by the phone settings screen to format the last poll time. */
export function formatLastPoll(ms: number | null): string {
  return formatTimeSeconds(ms) || '아직 없음'
}
