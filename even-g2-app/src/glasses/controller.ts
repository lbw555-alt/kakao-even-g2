import {
  AudioInputSource,
  CreateStartUpPageContainer,
  EventSourceType,
  ListContainerProperty,
  ListItemContainerProperty,
  OsEventTypeList,
  RebuildPageContainer,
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
  loadClearedUpTo,
  loadCursor,
  saveClearedUpTo,
  saveCursor,
  saveEpoch,
  type ClearedUpToMap,
  type StorageBackend,
} from '../lib/storage'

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

type PageSpec =
  | { kind: 'text'; layoutKey: string; content: string }
  | { kind: 'list'; layoutKey: string; items: string[]; title?: string }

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
  private clearedUpTo: ClearedUpToMap = {}
  private stateVersion = 0
  private epoch: string | null = null
  private bridgeOnline = false
  private lastPollAt: number | null = null

  private pageCreated = false
  private lastLayoutKey: string | null = null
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
    const [saved, cleared] = await Promise.all([
      loadCursor(this.store).catch(() => ({ cursor: 0, stateVersion: 0, epoch: '' })),
      loadClearedUpTo(this.store).catch(() => ({})),
    ])
    this.cursor = saved.cursor
    // Rooms live only in memory, so after a restart the list is empty even when
    // the saved stateVersion matches the server's. Always start at 0 so the first
    // poll returns the current state blob instead of leaving the screen on 'loading'.
    this.stateVersion = 0
    this.epoch = saved.epoch || null
    this.clearedUpTo = cleared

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
    this.pending = null
    this.cursor = 0
    this.clearedUpTo = {}
    this.stateVersion = 0
    this.epoch = null
    this.lastError = null
    this.bridgeOnline = false
    await Promise.all([
      saveCursor(this.store, 0, 0, '').catch(() => undefined),
      saveClearedUpTo(this.store, {}).catch(() => undefined),
    ])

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
      if (this.currentRoomId && !this.rooms.some((r) => r.id === this.currentRoomId)) {
        this.currentRoomId = null
        if (this.screen === 'room' || this.screen === 'menu' || this.screen === 'stt_confirm') {
          this.screen = 'list'
        }
      }
      const room = this.getCurrentRoom()
      if (room) this.pages = buildConversationPages(this.unreadRoom(room) ?? { ...room, messages: [] })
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
    if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await this.handleDoubleClick()
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_EVENT) {
      // Tap-then-long-press starts (SDK 0.0.14+). Only the R1 ring triggers voice reply.
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) await this.startRecording('ring')
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) {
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
    if (sysType === OsEventTypeList.CLICK_EVENT) {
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
        // Everything seen in the room is marked read on the way out.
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
      case 'list':
        if (this.rooms.length === 0) {
          // empty-state text screen: tap refreshes the view (polling keeps running)
          this.scheduleRender()
        }
        return
      case 'room': {
        if (this.recording) {
          if (this.recording.via === 'tap') await this.finishRecording()
          return
        }
        this.menuItems = [...QUICK_REPLIES, MENU_VOICE, MENU_BACK]
        this.screen = 'menu'
        this.scheduleRender()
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

  private async handleListSelect(index: number, itemName?: string): Promise<void> {
    if (this.screen === 'list') {
      const visible = this.visibleRooms()
      let room: Room | undefined = visible[index]
      if (!room && itemName) room = visible.find((r) => formatRoomItem(r) === itemName)
      if (!room) return
      this.openRoom(room)
      return
    }
    if (this.screen === 'menu') {
      const room = this.getCurrentRoom()
      if (!room) {
        this.returnToList()
        return
      }
      const selected = this.menuItems[index] ?? itemName ?? ''
      if (selected === MENU_BACK) {
        this.screen = 'room'
        this.scheduleRender()
        return
      }
      if (selected === MENU_VOICE) {
        await this.startRecording('tap')
        return
      }
      if (selected) await this.sendText(selected)
    }
  }

  private handleScroll(delta: number): void {
    // A room is now a single scrollable TextContainer page: the firmware scrolls
    // the text natively and there are no previous/next pages to switch to.
    if (this.screen !== 'room' || this.pages.length <= 1) return
    const next = Math.min(this.pages.length - 1, Math.max(0, this.pageIndex + delta))
    if (next === this.pageIndex) return
    this.pageIndex = next
    this.scheduleRender()
  }

  private openRoom(room: Room): void {
    this.currentRoomId = room.id
    const unread = this.unreadRoom(room)
    this.pages = buildConversationPages(unread ?? { ...room, messages: [] })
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

  /** A room as the user still has to see it: messages at or before clearedUpTo[room.id] are dropped. */
  private unreadRoom(room: Room): Room | null {
    const cleared = this.clearedUpTo[room.id] ?? 0
    const messages =
      cleared > 0
        ? room.messages.filter((m) => !(typeof m.time === 'number' && m.time <= cleared))
        : room.messages
    if (messages.length === 0) return null
    return messages === room.messages ? room : { ...room, messages }
  }

  private visibleRooms(): Room[] {
    const out: Room[] = []
    for (const room of this.rooms) {
      const unread = this.unreadRoom(room)
      if (unread) out.push(unread)
    }
    return out
  }

  private latestRoomMessageTime(room: Room): number {
    let latest = 0
    for (const m of room.messages) {
      if (typeof m.time === 'number' && Number.isFinite(m.time) && m.time > latest) latest = m.time
    }
    if (latest === 0 && typeof room.updatedAt === 'number' && Number.isFinite(room.updatedAt)) {
      latest = room.updatedAt
    }
    return latest
  }

  /**
   * Leaving the current room (or its reply menu / result screen) for the room
   * list marks every message seen in that room as read. Recording or replying
   * while inside the room never clears anything; only this trip back to the
   * list updates clearedUpTo.
   */
  private returnToList(): void {
    const room = this.getCurrentRoom()
    if (room) {
      const latest = this.latestRoomMessageTime(room)
      const prev = this.clearedUpTo[room.id] ?? 0
      if (latest > prev) {
        this.clearedUpTo = { ...this.clearedUpTo, [room.id]: latest }
        void saveClearedUpTo(this.store, this.clearedUpTo).catch(() => undefined)
      }
    }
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
          kind: 'text',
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
          kind: 'text',
          layoutKey: 'text',
          content: '카카오톡 알림을 불러오는 중...\n\n태블릿 브리지 앱이 켜져 있는지 확인하세요.',
        }
      case 'error':
        return {
          kind: 'text',
          layoutKey: 'text',
          content: `${this.lastError ?? '오류가 발생했습니다.'}\n\n두 번 탭: 종료`,
        }
      case 'list': {
        const visible = this.visibleRooms()
        if (visible.length === 0) {
          return {
            kind: 'text',
            layoutKey: 'text',
            content:
              '새 메시지가 없습니다.\n\n' +
              `태블릿 연결: ${this.bridgeOnline ? '켜짐' : '꺼져 있음'}\n\n` +
              '· 두 번 탭: 종료',
          }
        }
        return {
          kind: 'list',
          layoutKey: 'rooms',
          items: visible.slice(0, 20).map(formatRoomItem),
        }
      }
      case 'room': {
        if (!room) {
          return { kind: 'text', layoutKey: 'text', content: '대화방을 찾을 수 없습니다.\n두 번 탭: 목록' }
        }
        if (this.pages.length === 0) {
          this.pages = buildConversationPages(this.unreadRoom(room) ?? { ...room, messages: [] })
        }
        const pageText = this.pages[this.pageIndex] ?? this.pages[0] ?? ''
        const header = formatRoomHeader(room, this.pageIndex, this.pages.length)
        const content = `${header}\n${ROOM_PAGE_SEPARATOR}\n${pageText}\n${ROOM_PAGE_SEPARATOR}\n${ROOM_PAGE_FOOTER}`
        return { kind: 'text', layoutKey: 'text', content }
      }
      case 'menu': {
        if (!room) {
          return { kind: 'text', layoutKey: 'text', content: '대화방을 찾을 수 없습니다.' }
        }
        this.menuItems = [...QUICK_REPLIES, MENU_VOICE, MENU_BACK]
        return {
          kind: 'list',
          layoutKey: 'menu',
          title: `답장 보내기 · ${limitChars(room.name, 24)}`,
          items: this.menuItems,
        }
      }
      case 'recording':
        return {
          kind: 'text',
          layoutKey: 'text',
          content:
            '음성 답장 녹음 중...\n\n' +
            '링을 누른 채로 말하세요.\n' +
            '손을 떼면 받아쓰기를 시작합니다.\n\n' +
            '(최대 60초 · 두 번 탭: 취소)',
        }
      case 'stt_wait':
        return {
          kind: 'text',
          layoutKey: 'text',
          content: '음성 인식 중...\n\n태블릿에서 한국어 받아쓰기를 하고 있습니다.\n잠시만 기다려 주세요.',
        }
      case 'stt_confirm':
        return {
          kind: 'text',
          layoutKey: 'text',
          content:
            '이렇게 보낼까요?\n\n' +
            `「${limitChars(this.sttText, 220)}」\n\n` +
            '탭: 전송 · 두 번 탭: 취소',
        }
      case 'sending':
        return { kind: 'text', layoutKey: 'text', content: this.resultMessage || '전송 중...' }
      case 'result':
        return {
          kind: 'text',
          layoutKey: 'text',
          content: `${this.resultMessage}\n\n탭: 돌아가기 · 두 번 탭: 목록`,
        }
      default:
        return { kind: 'text', layoutKey: 'text', content: '...' }
    }
  }

  private buildCreateContainer(spec: PageSpec): CreateStartUpPageContainer {
    if (spec.kind === 'list') {
      if (spec.title) {
        return new CreateStartUpPageContainer({
          containerTotalNum: 2,
          textObject: [
            new TextContainerProperty({
              xPosition: 0,
              yPosition: 0,
              width: 576,
              height: 56,
              borderWidth: 0,
              paddingLength: 4,
              containerID: 1,
              containerName: 'menu-title',
              isEventCapture: 0,
              zOrderIndex: 1,
              content: limitChars(spec.title, 28),
            }),
          ],
          listObject: [
            new ListContainerProperty({
              xPosition: 0,
              yPosition: 56,
              width: 576,
              height: 232,
              borderWidth: 0,
              paddingLength: 4,
              containerID: 2,
              containerName: 'menu-list',
              isEventCapture: 1,
              zOrderIndex: 2,
              itemContainer: new ListItemContainerProperty({
                itemCount: spec.items.length,
                itemWidth: 576,
                isItemSelectBorderEn: 1,
                itemName: spec.items.map((item) => limitChars(item, 64)),
              }),
            }),
          ],
        })
      }
      return new CreateStartUpPageContainer({
        containerTotalNum: 1,
        listObject: [
          new ListContainerProperty({
            xPosition: 0,
            yPosition: 0,
            width: 576,
            height: 288,
            borderWidth: 0,
            paddingLength: 4,
            containerID: 1,
            containerName: 'rooms',
            isEventCapture: 1,
            itemContainer: new ListItemContainerProperty({
              itemCount: spec.items.length,
              itemWidth: 576,
              isItemSelectBorderEn: 1,
              itemName: spec.items.map((item) => limitChars(item, 64)),
            }),
          }),
        ],
      })
    }
    return new CreateStartUpPageContainer({
      containerTotalNum: 1,
      textObject: [this.mainTextContainer(spec.content)],
    })
  }

  private buildRebuildContainer(spec: PageSpec): RebuildPageContainer {
    if (spec.kind === 'list') {
      if (spec.title) {
        return new RebuildPageContainer({
          containerTotalNum: 2,
          textObject: [
            new TextContainerProperty({
              xPosition: 0,
              yPosition: 0,
              width: 576,
              height: 56,
              borderWidth: 0,
              paddingLength: 4,
              containerID: 1,
              containerName: 'menu-title',
              isEventCapture: 0,
              zOrderIndex: 1,
              content: limitChars(spec.title, 28),
            }),
          ],
          listObject: [
            new ListContainerProperty({
              xPosition: 0,
              yPosition: 56,
              width: 576,
              height: 232,
              borderWidth: 0,
              paddingLength: 4,
              containerID: 2,
              containerName: 'menu-list',
              isEventCapture: 1,
              zOrderIndex: 2,
              itemContainer: new ListItemContainerProperty({
                itemCount: spec.items.length,
                itemWidth: 576,
                isItemSelectBorderEn: 1,
                itemName: spec.items.map((item) => limitChars(item, 64)),
              }),
            }),
          ],
        })
      }
      return new RebuildPageContainer({
        containerTotalNum: 1,
        listObject: [
          new ListContainerProperty({
            xPosition: 0,
            yPosition: 0,
            width: 576,
            height: 288,
            borderWidth: 0,
            paddingLength: 4,
            containerID: 1,
            containerName: 'rooms',
            isEventCapture: 1,
            itemContainer: new ListItemContainerProperty({
              itemCount: spec.items.length,
              itemWidth: 576,
              isItemSelectBorderEn: 1,
              itemName: spec.items.map((item) => limitChars(item, 64)),
            }),
          }),
        ],
      })
    }
    return new RebuildPageContainer({
      containerTotalNum: 1,
      textObject: [this.mainTextContainer(spec.content)],
    })
  }

  private mainTextContainer(content: string): TextContainerProperty {
    return new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 4,
      containerID: 1,
      containerName: 'main',
      isEventCapture: 1,
      content: content.slice(0, MAX_REBUILD_TEXT_CHARS),
    })
  }

  private upgradeMainText(content: string): Promise<boolean> {
    return this.bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 1,
        containerName: 'main',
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
        await this.bridge.createStartUpPageContainer(this.buildCreateContainer(spec))
        this.pageCreated = true
        this.lastLayoutKey = spec.layoutKey
        return
      }
      if (spec.kind === 'list') {
        await this.bridge.rebuildPageContainer(this.buildRebuildContainer(spec))
        this.lastLayoutKey = spec.layoutKey
        return
      }
      if (this.lastLayoutKey !== spec.layoutKey) {
        // rebuildPageContainer accepts at most 1,000 chars per TextContainer, so
        // long conversations are finished in place with a 2,000-char upgrade.
        await this.bridge.rebuildPageContainer(this.buildRebuildContainer(spec))
        this.lastLayoutKey = spec.layoutKey
        if (spec.content.length > MAX_REBUILD_TEXT_CHARS) {
          await this.upgradeMainText(spec.content)
        }
        return
      }
      await this.upgradeMainText(spec.content)
    })
  }
}

/** Helper used by the phone settings screen to format the last poll time. */
export function formatLastPoll(ms: number | null): string {
  return formatTimeSeconds(ms) || '아직 없음'
}
