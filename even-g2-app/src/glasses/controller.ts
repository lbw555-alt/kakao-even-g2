import {
  AudioInputSource,
  CreateStartUpPageContainer,
  EventSourceType,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { RelayClient, RelayError } from '../lib/api'
import { bytesToBase64, decryptText, encryptText } from '../lib/crypto'
import {
  buildConversationPages,
  formatRoomHeader,
  formatRoomItem,
  formatTimeSeconds,
  limitChars,
  sortRooms,
  textWidthPx,
  truncateToWidth,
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
import { loadCursor, saveCursor, saveEpoch, type StorageBackend } from '../lib/storage'

type Screen =
  | 'loading'
  | 'setup'
  | 'list'
  | 'room'
  | 'menu'
  | 'recording'
  | 'stt_wait'
  | 'stt_confirm'
  | 'sending'
  | 'result'
  | 'error'

/**
 * `text`   — one full-screen visible TextContainer (`main`, isEventCapture 1):
 *            the firmware scrolls long conversation pages natively.
 * `cursor` — two full-screen TextContainers: a transparent capture layer
 *            (`evt`, content ' ', isEventCapture 1) that receives every
 *            tap/swipe, and the visible `main` (isEventCapture 0) written with
 *            textContainerUpgrade. Used for the room list and reply menu so a
 *            swipe is always a clean SCROLL event (no listEvent dependency, no
 *            scroll-bounce) and a single tap (CLICK_EVENT) opens the item
 *            under the ▶ cursor.
 */
type LayoutKey = 'text' | 'cursor'

type PageSpec = { layoutKey: LayoutKey; content: string }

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
// Even Hub SDK 0.0.16 limits: create/rebuild text containers accept at most
// 1,000 characters; textContainerUpgrade accepts at most 2,000.
const MAX_REBUILD_TEXT_CHARS = 1000
const MAX_UPGRADE_TEXT_CHARS = 2000

// Cursor layout containers. `evt` is the only input-capturing container and
// holds nothing but a space, so the firmware never scrolls or bounces it.
const CAPTURE_CONTAINER_ID = 1
const CAPTURE_CONTAINER_NAME = 'evt'
const MAIN_CONTAINER_ID = 2
const MAIN_CONTAINER_NAME = 'main'
// `text` layout keeps the single capturing container as id 1 named `main`.
const TEXT_MAIN_CONTAINER_ID = 1

// G2 fits 10 lines (568×280 px, 27 px/line): header + separator + rows.
const LIST_ROWS = 7
const MENU_ROWS = 7
const MAX_LIST_ROOMS = 20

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
  private bridgeOnline = false
  private lastPollAt: number | null = null

  private pageCreated = false
  private lastLayoutKey: LayoutKey | null = null
  private lastRenderedContent: string | null = null
  private renderTimer: ReturnType<typeof setTimeout> | null = null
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
    this.pending = null
    this.cursor = 0
    this.stateVersion = 0
    this.epoch = null
    this.lastError = null
    this.bridgeOnline = false
    await saveCursor(this.store, 0, 0, '').catch(() => undefined)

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
    if (this.renderTimer) clearTimeout(this.renderTimer)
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
      const room = this.getCurrentRoom()
      if (room) this.pages = buildConversationPages(this.unreadRoom(room))
      if (this.pages.length > 0) this.pageIndex = Math.min(this.pageIndex, this.pages.length - 1)
      if (this.screen === 'list' || this.screen === 'room' || this.screen === 'menu' || this.screen === 'loading' || this.screen === 'error') {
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
      // Tap-then-long-press starts (SDK 0.0.14+). Only the R1 ring triggers voice reply.
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) await this.startRecording('ring')
      return
    }
    if (
      sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT ||
      textType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT
    ) {
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) await this.finishRecording()
      return
    }
    if (event.listEvent) {
      const index = event.listEvent.currentSelectItemIndex ?? 0
      await this.handleListSelect(index, event.listEvent.currentSelectItemName)
      return
    }
    if (textType === OsEventTypeList.SCROLL_TOP_EVENT) {
      this.handleScroll(1) // swipe up -> older page
      return
    }
    if (textType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      this.handleScroll(-1) // swipe down -> newer page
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
      const next = Math.min(rooms.length - 1, Math.max(0, this.listIndex + delta))
      if (next === this.listIndex) return
      this.listIndex = next
      this.scheduleRender()
      return
    }
    if (this.screen === 'menu') {
      const items = this.currentMenuItems()
      if (items.length === 0) return
      const next = Math.min(items.length - 1, Math.max(0, this.menuIndex + delta))
      if (next === this.menuIndex) return
      this.menuIndex = next
      this.scheduleRender()
      return
    }
    // A room is a single natively scrollable TextContainer page: the firmware
    // scrolls the text itself and there are no previous/next pages to switch to.
    if (this.screen !== 'room' || this.pages.length <= 1) return
    const next = Math.min(this.pages.length - 1, Math.max(0, this.pageIndex + delta))
    if (next === this.pageIndex) return
    this.pageIndex = next
    this.scheduleRender()
  }

  private openRoom(room: Room): void {
    const idx = this.listRooms().findIndex((r) => r.id === room.id)
    if (idx >= 0) this.listIndex = idx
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

  private visibleRooms(): Room[] {
    return this.rooms
  }

  /** Rooms shown in the cursor list (same 20-room cap as before v0.3.3). */
  private listRooms(): Room[] {
    return this.visibleRooms().slice(0, MAX_LIST_ROOMS)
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
    this.screen = 'list'
    this.scheduleRender()
    this.emitStatus()
  }

  // ------------------------------------------------------------------ rendering

  private computePageSpec(): PageSpec {
    const room = this.getCurrentRoom()
    switch (this.screen) {
      case 'setup':
        return {
          layoutKey: 'text',
          content:
            '카카오톡 알림 설정이 필요합니다.\n\n' +
            '휴대폰의 Even 앱에서 이 앱 화면을 열어\n' +
            '서버 주소 · 서버 비밀번호 · 내용 암호를\n' +
            '입력하고 저장하세요.\n\n' +
            '저장하면 잠시 후 자동으로 연결됩니다.',
        }
      case 'loading':
        return {
          layoutKey: 'text',
          content: '카카오톡 알림을 불러오는 중...\n\n태블릿 브리지 앱이 켜져 있는지 확인하세요.',
        }
      case 'error':
        return {
          layoutKey: 'text',
          content: `${this.lastError ?? '오류가 발생했습니다.'}\n\n두 번 탭: 종료`,
        }
      case 'list': {
        if (this.listRooms().length === 0) {
          return {
            layoutKey: 'text',
            content:
              '새 메시지가 없습니다.\n\n' +
              `태블릿 연결: ${this.bridgeOnline ? '켜짐' : '꺼져 있음'}\n\n` +
              '· 두 번 탭: 종료',
          }
        }
        return { layoutKey: 'cursor', content: this.buildListContent() }
      }
      case 'room': {
        if (!room) {
          return { layoutKey: 'text', content: '대화방을 찾을 수 없습니다.\n두 번 탭: 목록' }
        }
        if (this.pages.length === 0) {
          this.pages = buildConversationPages(this.unreadRoom(room))
        }
        const pageText = this.pages[this.pageIndex] ?? this.pages[0] ?? ''
        const header = formatRoomHeader(room, this.pageIndex, this.pages.length)
        const content = `${header}\n${ROOM_PAGE_SEPARATOR}\n${pageText}\n${ROOM_PAGE_SEPARATOR}\n${ROOM_PAGE_FOOTER}`
        return { layoutKey: 'text', content }
      }
      case 'menu': {
        if (!room) {
          return { layoutKey: 'text', content: '대화방을 찾을 수 없습니다.' }
        }
        return { layoutKey: 'cursor', content: this.buildMenuContent(room) }
      }
      case 'recording':
        return {
          layoutKey: 'text',
          content:
            '음성 답장 녹음 중...\n\n' +
            '링을 누른 채로 말하세요.\n' +
            '손을 떼면 받아쓰기를 시작합니다.\n\n' +
            '(최대 60초 · 두 번 탭: 취소)',
        }
      case 'stt_wait':
        return {
          layoutKey: 'text',
          content: '음성 인식 중...\n\n태블릿에서 한국어 받아쓰기를 하고 있습니다.\n잠시만 기다려 주세요.',
        }
      case 'stt_confirm':
        return {
          layoutKey: 'text',
          content:
            '이렇게 보낼까요?\n\n' +
            `「${limitChars(this.sttText, 220)}」\n\n` +
            '탭: 전송 · 두 번 탭: 취소',
        }
      case 'sending':
        return { layoutKey: 'text', content: this.resultMessage || '전송 중...' }
      case 'result':
        return {
          layoutKey: 'text',
          content: `${this.resultMessage}\n\n탭: 돌아가기 · 두 번 탭: 목록`,
        }
      default:
        return { layoutKey: 'text', content: '...' }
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

  private buildCreateContainer(spec: PageSpec): CreateStartUpPageContainer {
    if (spec.layoutKey === 'cursor') {
      return new CreateStartUpPageContainer({
        containerTotalNum: 2,
        textObject: [this.captureContainer(), this.cursorMainContainer(spec.content)],
      })
    }
    return new CreateStartUpPageContainer({
      containerTotalNum: 1,
      textObject: [this.mainTextContainer(spec.content)],
    })
  }

  private buildRebuildContainer(spec: PageSpec): RebuildPageContainer {
    if (spec.layoutKey === 'cursor') {
      return new RebuildPageContainer({
        containerTotalNum: 2,
        textObject: [this.captureContainer(), this.cursorMainContainer(spec.content)],
      })
    }
    return new RebuildPageContainer({
      containerTotalNum: 1,
      textObject: [this.mainTextContainer(spec.content)],
    })
  }

  /**
   * Transparent full-screen input surface for the cursor layout: it is the only
   * isEventCapture container and holds just a space, so the firmware never
   * scrolls or bounces the visible content on a swipe.
   */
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

  /** Visible, non-capturing text container of the cursor layout. */
  private cursorMainContainer(content: string): TextContainerProperty {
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
      content: content.slice(0, MAX_REBUILD_TEXT_CHARS),
    })
  }

  /** Single capturing container for the `text` layout (native scroll for long rooms). */
  private mainTextContainer(content: string): TextContainerProperty {
    return new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 4,
      containerID: TEXT_MAIN_CONTAINER_ID,
      containerName: MAIN_CONTAINER_NAME,
      isEventCapture: 1,
      content: content.slice(0, MAX_REBUILD_TEXT_CHARS),
    })
  }

  private upgradeMainText(content: string, layoutKey: LayoutKey): Promise<boolean> {
    return this.bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: layoutKey === 'cursor' ? MAIN_CONTAINER_ID : TEXT_MAIN_CONTAINER_ID,
        containerName: MAIN_CONTAINER_NAME,
        content: content.slice(0, MAX_UPGRADE_TEXT_CHARS),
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

  private scheduleRender(): void {
    if (this.renderTimer) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null
      void this.renderNow().catch((err) => console.error('[kakao] render error', err))
    }, 60)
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
    const spec = this.computePageSpec()
    await this.serialize(async () => {
      if (!this.pageCreated) {
        const result = await this.bridge.createStartUpPageContainer(this.buildCreateContainer(spec))
        if (result !== StartUpPageCreateResult.success) {
          // Leave pageCreated false so the next render tries creating it again.
          console.error('[kakao] createStartUpPageContainer failed', result)
          return
        }
        this.pageCreated = true
        this.lastLayoutKey = spec.layoutKey
        this.lastRenderedContent = spec.content
        // createStartUpPageContainer accepts at most 1,000 chars per container,
        // so a long conversation is finished in place with a 2,000-char upgrade.
        if (spec.content.length > MAX_REBUILD_TEXT_CHARS) {
          await this.upgradeMainText(spec.content, spec.layoutKey)
        }
        return
      }
      if (this.lastLayoutKey !== spec.layoutKey) {
        await this.bridge.rebuildPageContainer(this.buildRebuildContainer(spec))
        this.lastLayoutKey = spec.layoutKey
        this.lastRenderedContent = spec.content
        if (spec.content.length > MAX_REBUILD_TEXT_CHARS) {
          await this.upgradeMainText(spec.content, spec.layoutKey)
        }
        return
      }
      // Sending the very same text again only makes the firmware redraw (and
      // snap any native scroll position back), so no-op renders are skipped.
      if (spec.content === this.lastRenderedContent) return
      const ok = await this.upgradeMainText(spec.content, spec.layoutKey)
      if (ok) this.lastRenderedContent = spec.content
    })
  }
}
/** Helper used by the phone settings screen to format the last poll time. */
export function formatLastPoll(ms: number | null): string {
  return formatTimeSeconds(ms) || '아직 없음'
}
