import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { OsEventTypeList, validateEvenHubPageContainer, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { GlassesController } from './controller'
import { textWidthPx, WRAP_WIDTH } from '../lib/format'
import { encryptText, decryptText } from '../lib/crypto'
import type { Settings } from '../lib/protocol'
import type { StorageBackend } from '../lib/storage'

const require = createRequire(import.meta.url)
const { createRelay } = require('../../../server/src/relay.js')

const ACCESS_KEY = 'controller-test-key-1234'
const CONTENT_PASS = 'content-pass-1234'

class FakeBridge {
  page: any = null
  updates: any[] = []
  rebuildCalls = 0
  shutdownCalls: number[] = []
  audioControlCalls: Array<{ isOpen: boolean; source?: unknown }> = []
  storage: Record<string, string> = {}
  private listeners: Array<(event: any) => void> = []

  async getLocalStorage(key: string): Promise<string> {
    return this.storage[key] ?? ''
  }

  async setLocalStorage(key: string, value: string): Promise<boolean> {
    this.storage[key] = value
    return true
  }

  onEvenHubEvent(callback: (event: any) => void): () => void {
    this.listeners.push(callback)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== callback)
    }
  }

  async createStartUpPageContainer(container: any): Promise<number> {
    this.page = container
    return 0
  }

  async rebuildPageContainer(container: any): Promise<boolean> {
    this.rebuildCalls += 1
    this.page = container
    return true
  }

  async textContainerUpgrade(container: any): Promise<boolean> {
    this.updates.push(container)
    const target = this.page?.textObject?.find(
      (c: any) => c.containerID === container.containerID && c.containerName === container.containerName,
    )
    if (target) target.content = container.content
    return true
  }

  async audioControl(isOpen: boolean, source?: unknown): Promise<boolean> {
    this.audioControlCalls.push({ isOpen, source })
    return true
  }

  async shutDownPageContainer(exitMode?: number): Promise<boolean> {
    this.shutdownCalls.push(exitMode ?? 0)
    return true
  }

  emit(event: any): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  /** The visible text container (`main`); the capture layer `evt` stays ' '. */
  container(name: string): any {
    return this.page?.textObject?.find((c: any) => c.containerName === name) ?? null
  }

  get content(): string {
    return this.container('main')?.content ?? ''
  }

  /** Visible lines of the current screen (header, separator, rows...). */
  get lines(): string[] {
    return this.content.split('\n')
  }
}

/** SCROLL_TOP_EVENT (1): swipe up — moves the ▶ cursor up / turns to the previous (newer) page. */
const SCROLL_TOP = { textEvent: { eventType: 1 } }
/** SCROLL_BOTTOM_EVENT (2): swipe down — moves the ▶ cursor down / turns to the next (older) page. */
const SCROLL_BOTTOM = { textEvent: { eventType: 2 } }
/** One temple tap: protobuf omits CLICK_EVENT(0), so eventType is undefined. */
const TAP = { sysEvent: {} }
/** R1 ring long press start (LONG_PRESS_EVENT=9) / release (10) with eventSource TOUCH_EVENT_FROM_RING=2. */
const RING_LONG_PRESS = { sysEvent: { eventType: 9, eventSource: 2 } }
const RING_LONG_PRESS_RELEASE = { sysEvent: { eventType: 10, eventSource: 2 } }
/** R1 ring swipe: SCROLL_TOP_EVENT (1) / SCROLL_BOTTOM_EVENT (2) arrive through sysEvent with TOUCH_EVENT_FROM_RING=2. */
const RING_SCROLL_TOP = { sysEvent: { eventType: 1, eventSource: 2 } }
const RING_SCROLL_BOTTOM = { sysEvent: { eventType: 2, eventSource: 2 } }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** Right temple long press (TOUCH_EVENT_FROM_GLASSES_R=1) — not the ring. */
const TEMPLE_LONG_PRESS = { sysEvent: { eventType: 9, eventSource: 1 } }

function makeMemoryStore(): StorageBackend & { data: Record<string, string> } {
  const data: Record<string, string> = {}
  return {
    data,
    get: async (key) => data[key] ?? '',
    set: async (key, value) => {
      data[key] = value
    },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function startRelay() {
  const relay = createRelay({ accessKey: ACCESS_KEY })
  return new Promise<{ relay: any; base: string; close: () => Promise<void> }>((resolve) => {
    relay.server.listen(0, '127.0.0.1', () => {
      const { port } = relay.server.address()
      resolve({
        relay,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => relay.server.close(() => r())),
      })
    })
  })
}

async function api(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-access-key': ACCESS_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as any }
}

let cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  cleanups = []
})

describe('GlassesController end-to-end with the real relay server', () => {
  it('lists rooms, opens a room, sends a quick reply and shows the result', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const roomLabelTime = new Date(2026, 11, 20, 10, 31).getTime()
    const statePayload = {
      v: 1,
      updatedAt: roomLabelTime,
      rooms: [
        {
          id: '모임방',
          name: '모임방',
          memberCount: 15,
          unread: 2,
          updatedAt: roomLabelTime,
          canReply: true,
          messages: [
            { sender: '민수', text: '밥 먹자 😂', time: roomLabelTime - 60_000 },
            { sender: '지영', text: '좋아', time: roomLabelTime },
          ],
        },
      ],
    }
    const stateBlob = await encryptText(JSON.stringify(statePayload), CONTENT_PASS)
    const posted = await api(server.base, 'POST', '/kakao/state', { blob: stateBlob, updatedAt: roomLabelTime })
    expect(posted.status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const settings: Settings = { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS }
    const events: string[] = []
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings,
      onStatus: (s) => events.push(s.screen),
    })
    cleanups.push(() => controller.stop())
    await controller.start()

    // The initial loading text page is created, then the decrypted room list is rebuilt
    // with the cursor layout: transparent capture layer `evt` + visible `main`.
    await waitFor(() => bridge.content.includes('모임방'), 4000, 'room list')
    expect(validateEvenHubPageContainer(bridge.page)).toEqual({ valid: true })
    expect(bridge.page.containerTotalNum).toBe(2)
    const capture = bridge.container('evt')
    const main = bridge.container('main')
    expect(capture.isEventCapture).toBe(1)
    expect(capture.content).toBe(' ')
    expect(main.isEventCapture).toBe(0)
    expect(main.containerID).toBe(2)
    expect(bridge.lines).toEqual(['대화방 1/1 · 위아래: 이동 · 탭: 열기', '────────────────', '▶ 모임방 (15명) · 2 · 10:31'])
    // The state was posted by the "bridge" role, so the server reports it online.
    expect(controller.getStatus().bridgeOnline).toBe(true)

    // Single tap opens the room under the ▶ cursor -> room view with message text and emoji replacement.
    bridge.emit(TAP)
    await waitFor(() => bridge.content.includes('밥 먹자 (웃음)'), 2000, 'room view')
    expect(controller.getStatus().screen).toBe('room')
    expect(bridge.content).toContain('모임방 (15명)')
    expect(bridge.content).toContain('[10:30] 민수')
    // Every screen keeps the same fixed two-container layout (evt + main), never rebuilt.
    expect(bridge.page.containerTotalNum).toBe(2)
    expect(bridge.container('evt').isEventCapture).toBe(1)
    expect(bridge.container('evt').content).toBe(' ')
    expect(bridge.container('main').containerID).toBe(2)
    expect(bridge.container('main').isEventCapture).toBe(0)
    expect(bridge.rebuildCalls).toBe(0)
    // Room screen: header, separator, body lines, separator, footer.
    expect(bridge.lines[0]).toBe('모임방 (15명)')
    expect(bridge.lines[1]).toBe('────────────────')
    expect(bridge.lines[bridge.lines.length - 2]).toBe('────────────────')
    expect(bridge.lines[bridge.lines.length - 1]).toBe('탭: 답장메뉴 · 링 길게: 음성 · 두 번: 목록')

    // Tap on the text container opens the reply menu as a ▶ cursor list.
    bridge.emit(TAP)
    await waitFor(() => bridge.content.includes('목록으로'), 2000, 'reply menu')
    expect(controller.getStatus().screen).toBe('menu')
    expect(bridge.page.containerTotalNum).toBe(2)
    expect(bridge.container('evt').isEventCapture).toBe(1)
    expect(bridge.container('main').isEventCapture).toBe(0)
    expect(bridge.rebuildCalls).toBe(0)
    expect(bridge.lines).toEqual([
      '답장 보내기 · 모임방',
      '────────────────',
      '▶ 네',
      '  오케이',
      '  지금 확인할게요',
      '  나중에 연락할게요',
      '  고마워요',
      '  음성 답장',
      '  목록으로',
    ])

    // Tap selects the quick reply "네" under the cursor.
    bridge.emit(TAP)

    // The tablet side polls /kakao/poll?role=bridge and receives the encrypted send command.
    await new Promise((r) => setTimeout(r, 120)) // let the event chain finish encrypting/posting
    const pollBridge = await api(server.base, 'GET', '/kakao/poll?role=bridge&wait=2000&cursor=0')
    const command = pollBridge.json.commands[0]
    expect(command).toBeTruthy()
    expect(command.type).toBe('send')
    expect(JSON.parse(await decryptText(command.blob, CONTENT_PASS))).toMatchObject({
      roomId: '모임방',
      text: '네',
    })

    // Tablet sends the result back; the controller's long-poll wakes up and shows the result screen.
    await api(server.base, 'POST', '/kakao/event', { type: 'send_result', cmdId: command.cmdId, ok: true })
    await waitFor(() => bridge.content.includes('전송됨'), 3000, 'result screen')
    expect(controller.getStatus().screen).toBe('result')

    // Tap returns to the room, which now includes the optimistically appended reply.
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'back to room')
    expect(bridge.content).toContain('네')

    // Double tap: room -> list (cursor stays on the room just read), list -> system exit confirmation dialog.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'back to list')
    await waitFor(() => bridge.content.includes('▶ 모임방'), 2000, 'cursor back on room list')
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown call')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('records glasses PCM, requests tablet STT, confirms the transcript and sends it', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const now = new Date(2026, 11, 20, 11, 0).getTime()
    const stateBlob = await encryptText(
      JSON.stringify({
        v: 1,
        updatedAt: now,
        rooms: [
          {
            id: '모임방',
            name: '모임방',
            memberCount: 15,
            unread: 1,
            updatedAt: now,
            canReply: true,
            messages: [{ sender: '민수', text: '오늘 몇 시에 볼까?', time: now }],
          },
        ],
      }),
      CONTENT_PASS,
    )
    await api(server.base, 'POST', '/kakao/state', { blob: stateBlob })

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('모임방'), 4000, 'room list')

    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room')
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'menu')
    await waitFor(() => bridge.content.includes('음성 답장'), 2000, 'menu rendered')

    // Swipe down (SCROLL_BOTTOM) 5 times moves the ▶ cursor to the tap-triggered voice fallback (index 5).
    for (let i = 0; i < 5; i += 1) bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 음성 답장'), 2000, 'voice row selected')
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording')
    await waitFor(() => bridge.audioControlCalls.length === 1, 1000, 'audioControl(true)')
    expect(bridge.audioControlCalls[0].isOpen).toBe(true)
    await waitFor(() => bridge.content.includes('음성 답장 녹음 중'), 2000, 'recording page rendered')

    // Audio frames arrive as audioEvent (0.5 s of 16 kHz mono s16le = 16000 bytes).
    for (let i = 0; i < 2; i += 1) {
      const pcm = new Uint8Array(8000).fill(0x11)
      bridge.emit({ audioEvent: { audioPcm: pcm } })
    }
    // Tap stops recording and posts the encrypted stt command.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'stt_wait', 2000, 'stt_wait')
    await waitFor(() => bridge.audioControlCalls.length === 2, 1000, 'audioControl(false)')
    expect(bridge.audioControlCalls[1].isOpen).toBe(false)

    await new Promise((r) => setTimeout(r, 120))
    const pollBridge = await api(server.base, 'GET', '/kakao/poll?role=bridge&wait=2000&cursor=0')
    const sttCmd = pollBridge.json.commands.find((c: any) => c.type === 'stt')
    expect(sttCmd).toBeTruthy()
    const sttPayload = JSON.parse(await decryptText(sttCmd.blob, CONTENT_PASS))
    expect(sttPayload.format).toBe('pcm_s16le')
    expect(sttPayload.sampleRate).toBe(16000)
    expect(sttPayload.channels).toBe(1)
    expect(atob(sttPayload.audioBase64).length).toBe(16000)

    // Tablet answers with the Korean transcript -> confirmation screen.
    await api(server.base, 'POST', '/kakao/event', {
      type: 'stt_result',
      cmdId: sttCmd.cmdId,
      ok: true,
      text: '오후 세 시에 봐',
    })
    await waitFor(() => bridge.content.includes('오후 세 시에 봐'), 3000, 'stt confirm screen')
    expect(controller.getStatus().screen).toBe('stt_confirm')
    expect(bridge.content).toContain('이렇게 보낼까요?')

    // Tap confirms -> sends the transcript as a reply and shows the result.
    bridge.emit({ sysEvent: {} })
    await new Promise((r) => setTimeout(r, 120))
    const pollBridge2 = await api(server.base, 'GET', '/kakao/poll?role=bridge&wait=0&cursor=0')
    const sendCmd = pollBridge2.json.commands.find((c: any) => c.type === 'send')
    expect(sendCmd).toBeTruthy()
    expect(JSON.parse(await decryptText(sendCmd.blob, CONTENT_PASS))).toMatchObject({
      roomId: '모임방',
      text: '오후 세 시에 봐',
    })
    await api(server.base, 'POST', '/kakao/event', { type: 'send_result', cmdId: sendCmd.cmdId, ok: true })
    await waitFor(() => bridge.content.includes('전송됨'), 3000, 'result screen')
    expect(controller.getStatus().screen).toBe('result')

    // Ring long press (LONG_PRESS_EVENT=9, eventSource=2) starts recording; release (10) ends it.
    bridge.emit({ sysEvent: {} }) // result -> room
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'back to room again')
    bridge.emit({ sysEvent: { eventType: 9, eventSource: 2 } })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'ring recording')
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000) } })
    bridge.emit({ sysEvent: { eventType: 10, eventSource: 2 } })
    await waitFor(() => controller.getStatus().screen === 'stt_wait', 2000, 'ring release -> stt_wait')
  })

  it('paginates a long conversation into 6-line pages and flips pages with SCROLL_BOTTOM/SCROLL_TOP', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const base = new Date(2026, 11, 20, 12, 0).getTime()
    const messages = Array.from({ length: 80 }, (_, i) => ({
      sender: '민수',
      text: `메시지 ${i + 1} ` + '가'.repeat(30),
      time: base + i * 60_000,
    }))
    const stateBlob = await encryptText(
      JSON.stringify({
        v: 1,
        updatedAt: base + 79 * 60_000,
        rooms: [
          {
            id: '모임방',
            name: '모임방',
            memberCount: 15,
            unread: 1,
            updatedAt: base + 79 * 60_000,
            canReply: true,
            messages,
          },
        ],
      }),
      CONTENT_PASS,
    )
    await api(server.base, 'POST', '/kakao/state', { blob: stateBlob })

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('모임방'), 4000, 'room list')
    expect(bridge.lines[2]).toContain('▶ 모임방 (15명)')

    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room opened')
    await waitFor(() => bridge.content.includes('메시지 80'), 2000, 'newest page')
    expect(bridge.page.containerTotalNum).toBe(2)
    expect(bridge.container('evt').isEventCapture).toBe(1)
    expect(bridge.container('main').containerID).toBe(2)
    expect(bridge.container('main').isEventCapture).toBe(0)
    expect(bridge.rebuildCalls).toBe(0)
    // Header + separator + up to 6 body lines + separator + footer = 10 lines.
    expect(bridge.lines).toHaveLength(10)
    expect(bridge.lines[0]).toMatch(/^모임방 \(15명\) · 1\/\d+$/)
    expect(bridge.lines[1]).toBe('────────────────')
    expect(bridge.lines[8]).toBe('────────────────')
    expect(bridge.lines[9]).toBe('탭: 답장메뉴 · 링 길게: 음성 · 두 번: 목록')
    expect(bridge.content.length).toBeLessThanOrEqual(1000)
    for (const line of bridge.lines) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
    const totalPages = Number(bridge.lines[0].split('/')[1])
    expect(totalPages).toBeGreaterThan(1)

    // Page 1 shows the newest messages (80, 79, 78); SCROLL_BOTTOM turns to the older page 2.
    const page1 = bridge.content
    expect(page1).toContain('메시지 80')
    expect(page1).not.toContain('메시지 77 ')
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.lines[0] === `모임방 (15명) · 2/${totalPages}`, 2000, 'page 2')
    expect(bridge.content).toContain('메시지 77')
    expect(bridge.content).not.toContain('메시지 80')
    expect(bridge.lines).toHaveLength(10)
    expect(bridge.content.length).toBeLessThanOrEqual(1000)
    expect(bridge.rebuildCalls).toBe(0)

    // SCROLL_TOP goes back to the previous (newer) page 1.
    bridge.emit(SCROLL_TOP)
    await waitFor(() => bridge.lines[0] === `모임방 (15명) · 1/${totalPages}`, 2000, 'back to page 1')
    expect(bridge.content).toContain('메시지 80')
    expect(bridge.rebuildCalls).toBe(0)
  })

  it('keeps a read room and its messages in the list and ignores a legacy clearedUpTo entry', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 20, 10, 0).getTime()
    const roomA = {
      id: '모임방',
      name: '모임방',
      memberCount: 15,
      unread: 2,
      updatedAt: t0 + 60_000,
      canReply: true,
      messages: [
        { sender: '민수', text: '첫 메시지', time: t0 },
        { sender: '지영', text: '읽을 메시지', time: t0 + 60_000 },
      ],
    }
    const roomB = {
      id: '가족방',
      name: '가족방',
      memberCount: 4,
      unread: 1,
      updatedAt: t0 + 30_000,
      canReply: true,
      messages: [{ sender: '송민경', text: '저녁 뭐 먹어?', time: t0 + 30_000 }],
    }
    const postState = async (rooms: unknown[]) => {
      const blob = await encryptText(JSON.stringify({ v: 1, updatedAt: t0 + 200_000, rooms }), CONTENT_PASS)
      const posted = await api(server.base, 'POST', '/kakao/state', { blob })
      expect(posted.status).toBe(200)
    }
    await postState([roomA, roomB])

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    // A previous version (v0.3.0/v0.3.1) saved read timestamps here. They must be ignored.
    const legacyCleared = JSON.stringify({ 모임방: t0 + 60_000 })
    store.data.kakaoClearedUpTo = legacyCleared
    const settings: Settings = { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS }
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings,
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('가족방'), 4000, 'room list')
    expect(bridge.lines[2]).toContain('▶ 모임방')
    expect(bridge.lines[3]).toContain('가족방')

    // Open 모임방 and read its messages — the legacy clearedUpTo entry does not trim them.
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room view')
    await waitFor(() => bridge.content.includes('읽을 메시지'), 2000, 'room message')
    expect(bridge.content).toContain('첫 메시지')

    // Opening the reply menu, moving the cursor to 목록으로 and tapping returns inside the room.
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'reply menu')
    for (let i = 0; i < 6; i += 1) bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 목록으로'), 2000, 'back row selected')
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'back to room')
    expect(store.data.kakaoClearedUpTo).toBe(legacyCleared)

    // Double tap: room -> list. The read room stays visible and no clearedUpTo is saved.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'back to list')
    await waitFor(() => bridge.content.includes('▶ 모임방'), 2000, 'both rooms still listed')
    expect(bridge.lines[2]).toContain('▶ 모임방')
    expect(bridge.lines[3]).toContain('가족방')
    expect(store.data.kakaoClearedUpTo).toBe(legacyCleared)

    // The room stays in the list after a restart, and reopening it shows the whole conversation.
    controller.stop()
    const bridge2 = new FakeBridge()
    const controller2 = new GlassesController({
      bridge: bridge2 as unknown as EvenAppBridge,
      store,
      settings,
    })
    cleanups.push(() => controller2.stop())
    await controller2.start()
    await postState([roomA, roomB])
    await waitFor(() => bridge2.content.includes('가족방'), 4000, 'room still listed after restart')
    expect(bridge2.lines[2]).toContain('▶ 모임방')
    expect(bridge2.lines[3]).toContain('가족방')

    bridge2.emit(TAP)
    await waitFor(() => controller2.getStatus().screen === 'room', 2000, 'reopened room')
    await waitFor(() => bridge2.content.includes('읽을 메시지'), 2000, 'read message still visible')
    expect(bridge2.content).toContain('첫 메시지')

    // A new message in 모임방 arrives and is appended to the existing conversation.
    await postState([
      {
        ...roomA,
        unread: 1,
        updatedAt: t0 + 180_000,
        messages: [...roomA.messages, { sender: '민수', text: '새 메시지', time: t0 + 180_000 }],
      },
      roomB,
    ])
    await waitFor(() => bridge2.content.includes('새 메시지'), 4000, 'new message visible')
    expect(bridge2.content).toContain('읽을 메시지')
    expect(bridge2.content).toContain('첫 메시지')
  })

  it('polls with stateVersion 0 after a restart so the room list loads even when the saved stateVersion matches the server', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const now = new Date(2026, 11, 22, 9, 0).getTime()
    const stateBlob = await encryptText(
      JSON.stringify({
        v: 1,
        updatedAt: now,
        rooms: [
          {
            id: '가족방',
            name: '가족방',
            memberCount: 4,
            unread: 1,
            updatedAt: now,
            canReply: true,
            messages: [{ sender: '송민경', text: '아침 먹었어?', time: now }],
          },
        ],
      }),
      CONTENT_PASS,
    )
    const posted = await api(server.base, 'POST', '/kakao/state', { blob: stateBlob })
    expect(posted.status).toBe(200)
    expect(posted.json.version).toBe(1)

    // A previous session persisted the same server epoch and the current stateVersion (1),
    // but rooms only live in memory, so a fresh controller starts with an empty list.
    const seedPoll = await api(server.base, 'GET', '/kakao/poll?role=glasses&wait=0&cursor=0&stateVersion=0')
    expect(seedPoll.json.state.version).toBe(1)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    store.data.kakaoEpoch = seedPoll.json.epoch
    store.data.kakaoStateVersion = '1'
    store.data.kakaoCursor = '0'

    const realFetch = globalThis.fetch
    const pollStateVersions: string[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/kakao/poll')) pollStateVersions.push(new URL(url).searchParams.get('stateVersion') ?? '')
      return realFetch(input, init)
    })
    cleanups.push(() => fetchSpy.mockRestore())

    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()

    await waitFor(() => bridge.content.includes('가족방'), 4000, 'room list after restart')
    expect(bridge.lines[2]).toContain('▶ 가족방')
    expect(controller.getStatus().screen).toBe('list')
    expect(pollStateVersions[0]).toBe('0')
  })

  it('moves the ▶ cursor with SCROLL events, keeps it in a 7-row window and opens the pointed room with one tap', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 22, 9, 0).getTime()
    // 12 rooms, newest first: 방1 is newest (row 0), 방12 is oldest.
    const rooms = Array.from({ length: 12 }, (_, i) => ({
      id: `방${i + 1}`,
      name: `방${i + 1}`,
      memberCount: 3,
      unread: i + 1,
      updatedAt: t0 - i * 60_000,
      canReply: true,
      messages: [{ sender: '민수', text: `${i + 1}번 방 메시지`, time: t0 - i * 60_000 }],
    }))
    const blob = await encryptText(JSON.stringify({ v: 1, updatedAt: t0, rooms }), CONTENT_PASS)
    expect((await api(server.base, 'POST', '/kakao/state', { blob })).status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('방1'), 4000, 'room list')

    // Header + separator + 7 rows = 9 lines, all within the G2 text area.
    expect(controller.getStatus().screen).toBe('list')
    expect(bridge.lines).toHaveLength(9)
    expect(bridge.lines[0]).toBe('대화방 1/12 · 위아래: 이동 · 탭: 열기')
    expect(bridge.lines[2]).toBe('▶ 방1 (3명) · 1 · 09:00')
    expect(bridge.lines[8]).toContain('방7')
    for (const line of bridge.lines) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)

    // SCROLL_TOP at the first row stays on 방1 (clamped at the top).
    bridge.emit(SCROLL_TOP)
    await new Promise((r) => setTimeout(r, 80))
    expect(bridge.lines[0]).toBe('대화방 1/12 · 위아래: 이동 · 탭: 열기')
    expect(bridge.content).toContain('▶ 방1')

    // Swipe down (SCROLL_BOTTOM_EVENT) moves the cursor down; the window follows it.
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방2'), 2000, 'cursor on 방2')
    // Spaced-out swipes (more than 350 ms apart) always move exactly one row.
    for (let target = 3; target <= 6; target += 1) {
      await sleep(380)
      bridge.emit(SCROLL_BOTTOM)
      await waitFor(() => bridge.content.includes(`▶ 방${target}`), 2000, `cursor on 방${target}`)
    }
    expect(bridge.lines[0]).toBe('대화방 6/12 · 위아래: 이동 · 탭: 열기')

    // Swipe up (SCROLL_TOP_EVENT) reverses direction → one row back; a rapid burst
    // then accelerates (1 → 2 → 3) and clamps at the first row.
    bridge.emit(SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 방5'), 2000, 'cursor back on 방5')
    for (let i = 0; i < 6; i += 1) bridge.emit(SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 방1'), 2000, 'cursor clamped on 방1')

    // Slow swipes to 방3, then three rapid swipes: +2 (→ 방5), +3 (→ 방8), +3 (→ 방11).
    await sleep(380)
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방2'), 2000, 'cursor on 방2 again')
    await sleep(380)
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방3'), 2000, 'cursor on 방3 again')
    for (let i = 0; i < 3; i += 1) bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방11'), 2000, 'accelerated cursor on 방11')
    expect(bridge.lines).toHaveLength(9)
    expect(bridge.lines[0]).toBe('대화방 11/12 · 위아래: 이동 · 탭: 열기')
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room opened by tap')
    await waitFor(() => bridge.content.includes('11번 방 메시지'), 2000, 'room 11 content')

    // Back to the list: the cursor stays on the room that was just read.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'back to list')
    await waitFor(() => bridge.content.includes('▶ 방11'), 2000, 'cursor kept on 방11')

    // A ListContainer-style listEvent still selects the room (compatibility).
    bridge.emit({ listEvent: { containerID: 1, currentSelectItemIndex: 1 } })
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room opened by listEvent')
    await waitFor(() => bridge.content.includes('2번 방 메시지'), 2000, 'room 2 content')
  }, 20000)

  it('handles single tap and double tap delivered as textEvent (isEventCapture TextContainer)', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const now = new Date(2026, 11, 23, 4, 0).getTime()
    const stateBlob = await encryptText(
      JSON.stringify({
        v: 1,
        updatedAt: now,
        rooms: [
          {
            id: '모임방',
            name: '모임방',
            memberCount: 15,
            unread: 1,
            updatedAt: now,
            canReply: true,
            messages: [{ sender: '민수', text: '밥 먹자', time: now }],
          },
        ],
      }),
      CONTENT_PASS,
    )
    expect((await api(server.base, 'POST', '/kakao/state', { blob: stateBlob })).status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('모임방'), 4000, 'room list')

    // Even G2 sends taps on a capturing TextContainer only as textEvent (no sysEvent).
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'room opened by textEvent tap')
    await waitFor(() => bridge.content.includes('밥 먹자'), 2000, 'room content')

    // A second textEvent tap opens the reply menu.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'menu opened by textEvent tap')
    await waitFor(() => bridge.content.includes('목록으로'), 2000, 'menu rendered')

    // textEvent tap on the cursor row "네" selects the quick reply and sends it.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await new Promise((r) => setTimeout(r, 120))
    const pollBridge = await api(server.base, 'GET', '/kakao/poll?role=bridge&wait=2000&cursor=0')
    const command = pollBridge.json.commands[0]
    expect(command).toBeTruthy()
    expect(command.type).toBe('send')
    expect(JSON.parse(await decryptText(command.blob, CONTENT_PASS))).toMatchObject({ roomId: '모임방', text: '네' })
    await api(server.base, 'POST', '/kakao/event', { type: 'send_result', cmdId: command.cmdId, ok: true })
    await waitFor(() => controller.getStatus().screen === 'result', 3000, 'result screen')

    // textEvent tap on the result screen returns to the room.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'room', 2000, 'result -> room by textEvent tap')

    // textEvent double tap in the room returns to the room list.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'room -> list by textEvent double tap')

    // textEvent double tap on the list asks the OS to confirm exit.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown by textEvent double tap')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('asks to confirm with 아니요/네 on an R1 ring long press, hides the room only on 네, persists it and restores it when a newer message arrives', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 23, 8, 0).getTime()
    const roomA = {
      id: '모임방',
      name: '모임방',
      memberCount: 15,
      unread: 2,
      updatedAt: t0 + 120_000,
      canReply: true,
      messages: [{ sender: '민수', text: '모임방 메시지', time: t0 + 120_000 }],
    }
    const roomB = {
      id: '가족방',
      name: '가족방',
      memberCount: 4,
      unread: 1,
      updatedAt: t0 + 60_000,
      canReply: true,
      messages: [{ sender: '송민경', text: '가족방 메시지', time: t0 + 60_000 }],
    }
    const roomC = {
      id: '동호회',
      name: '동호회',
      memberCount: 8,
      unread: 1,
      updatedAt: t0 + 30_000,
      canReply: true,
      messages: [{ sender: '철수', text: '동호회 메시지', time: t0 + 30_000 }],
    }
    const postState = async (rooms: unknown[], updatedAt = t0 + 200_000) => {
      const blob = await encryptText(JSON.stringify({ v: 1, updatedAt, rooms }), CONTENT_PASS)
      const posted = await api(server.base, 'POST', '/kakao/state', { blob })
      expect(posted.status).toBe(200)
    }
    await postState([roomA, roomB, roomC])

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const settings: Settings = { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS }
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings,
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('▶ 모임방'), 4000, 'room list')
    expect(bridge.lines[0]).toBe('대화방 1/3 · 위아래: 이동 · 탭: 열기')
    expect(bridge.lines[2]).toContain('▶ 모임방')
    expect(bridge.lines[3]).toContain('가족방')
    expect(bridge.lines[4]).toContain('동호회')

    // R1 ring long press on the list opens the delete confirmation instead of hiding right away.
    bridge.emit(RING_LONG_PRESS)
    await waitFor(() => controller.getStatus().screen === 'confirm_hide', 2000, 'confirm screen')
    await waitFor(() => bridge.content.includes('이 대화방을 목록에서 삭제할까요?'), 2000, 'confirm rendered')
    expect(controller.getStatus().roomsCount).toBe(3)
    expect(controller.getStatus().recording).toBe(false)
    expect(bridge.audioControlCalls).toHaveLength(0)
    expect(bridge.lines).toEqual([
      '이 대화방을 목록에서 삭제할까요?',
      '────────────────',
      '모임방',
      '',
      '▶ 아니요',
      '  네',
      '',
      '위아래: 선택 · 탭: 확인 · 두 번: 취소',
    ])
    for (const line of bridge.lines) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(bridge.page.containerTotalNum).toBe(2)
    expect(bridge.container('evt').isEventCapture).toBe(1)
    expect(bridge.container('main').isEventCapture).toBe(0)
    expect(bridge.rebuildCalls).toBe(0)
    expect(store.data.kakaoHiddenRooms).toBeUndefined()

    // A ring long press or release on the confirmation screen is ignored (no recording, no change).
    bridge.emit(RING_LONG_PRESS)
    bridge.emit(RING_LONG_PRESS_RELEASE)
    await sleep(80)
    expect(controller.getStatus().screen).toBe('confirm_hide')
    expect(controller.getStatus().recording).toBe(false)
    expect(bridge.audioControlCalls).toHaveLength(0)
    expect(bridge.content).toContain('▶ 아니요')

    // Ring swipes move between 아니요 (0) and 네 (1).
    bridge.emit(RING_SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 네'), 2000, 'cursor on 네')
    expect(bridge.lines[4]).toBe('  아니요')
    expect(bridge.lines[5]).toBe('▶ 네')
    bridge.emit(RING_SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 아니요'), 2000, 'cursor back on 아니요')
    expect(bridge.lines[4]).toBe('▶ 아니요')
    expect(bridge.lines[5]).toBe('  네')

    // Tap on 아니요 (the default) returns to the list without hiding anything.
    bridge.emit(TAP)
    await waitFor(() => controller.getStatus().screen === 'list', 2000, '아니요 -> list')
    await waitFor(() => bridge.content.includes('▶ 모임방'), 2000, 'room still listed after 아니요')
    expect(controller.getStatus().roomsCount).toBe(3)
    expect(bridge.lines[0]).toBe('대화방 1/3 · 위아래: 이동 · 탭: 열기')
    expect(store.data.kakaoHiddenRooms).toBeUndefined()

    // Double tap on the confirmation screen cancels it without hiding the room.
    bridge.emit(RING_LONG_PRESS)
    await waitFor(() => controller.getStatus().screen === 'confirm_hide', 2000, 'confirm screen again')
    await waitFor(() => bridge.content.includes('이 대화방을 목록에서 삭제할까요?'), 2000, 'confirm rendered again')
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'double tap -> list')
    expect(controller.getStatus().roomsCount).toBe(3)
    expect(bridge.content).toContain('▶ 모임방')
    expect(store.data.kakaoHiddenRooms).toBeUndefined()

    // Ring long press -> swipe to 네 -> tap hides the room under the ▶ cursor and persists the hidden map.
    bridge.emit(RING_LONG_PRESS)
    await waitFor(() => controller.getStatus().screen === 'confirm_hide', 2000, 'confirm screen third time')
    await waitFor(() => bridge.content.includes('▶ 아니요'), 2000, 'confirm default cursor')
    bridge.emit(RING_SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 네'), 2000, 'cursor on 네 again')
    bridge.emit(TAP)
    await waitFor(() => !bridge.content.includes('모임방'), 2000, 'room hidden from list')
    expect(controller.getStatus().screen).toBe('list')
    expect(controller.getStatus().roomsCount).toBe(2)
    expect(controller.getStatus().recording).toBe(false)
    expect(bridge.lines[0]).toBe('대화방 1/2 · 위아래: 이동 · 탭: 열기')
    expect(bridge.lines[2]).toContain('▶ 가족방')
    expect(bridge.lines[3]).toContain('동호회')
    expect(bridge.audioControlCalls).toHaveLength(0)
    // The hidden map (roomId -> hiddenUpdatedAt) is persisted right away.
    expect(JSON.parse(store.data.kakaoHiddenRooms)).toEqual({ 모임방: t0 + 120_000 })

    // Releasing the ring in the list (nothing was recording) is a no-op.
    bridge.emit(RING_LONG_PRESS_RELEASE)
    await new Promise((r) => setTimeout(r, 80))
    expect(controller.getStatus().screen).toBe('list')
    expect(bridge.content).not.toContain('모임방')
    expect(bridge.audioControlCalls).toHaveLength(0)

    // A long press from the temple (not the ring) is ignored on the list.
    bridge.emit(TEMPLE_LONG_PRESS)
    await new Promise((r) => setTimeout(r, 80))
    expect(controller.getStatus().screen).toBe('list')
    expect(bridge.content).toContain('▶ 가족방')
    expect(controller.getStatus().roomsCount).toBe(2)
    expect(bridge.audioControlCalls).toHaveLength(0)
    expect(JSON.parse(store.data.kakaoHiddenRooms)).toEqual({ 모임방: t0 + 120_000 })

    // Move the cursor to 동호회 and confirm with 네: that cursor room is hidden and the cursor is clamped.
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 동호회'), 2000, 'cursor on 동호회')
    bridge.emit(RING_LONG_PRESS)
    await waitFor(() => controller.getStatus().screen === 'confirm_hide', 2000, 'confirm for 동호회')
    await waitFor(() => bridge.lines[2] === '동호회', 2000, 'confirm names 동호회')
    expect(bridge.content).toContain('▶ 아니요')
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 네'), 2000, '네 selected for 동호회')
    bridge.emit(TAP)
    await waitFor(() => !bridge.content.includes('동호회'), 2000, '동호회 hidden')
    expect(controller.getStatus().roomsCount).toBe(1)
    expect(bridge.lines[0]).toBe('대화방 1/1 · 위아래: 이동 · 탭: 열기')
    expect(bridge.lines[2]).toContain('▶ 가족방')
    expect(JSON.parse(store.data.kakaoHiddenRooms)).toEqual({
      모임방: t0 + 120_000,
      동호회: t0 + 30_000,
    })

    // After a restart the hidden rooms are still gone (loaded from storage).
    controller.stop()
    const bridge2 = new FakeBridge()
    const controller2 = new GlassesController({
      bridge: bridge2 as unknown as EvenAppBridge,
      store,
      settings,
    })
    cleanups.push(() => controller2.stop())
    await controller2.start()
    await waitFor(() => bridge2.content.includes('가족방'), 4000, 'list after restart')
    expect(bridge2.content).not.toContain('모임방')
    expect(bridge2.content).not.toContain('동호회')
    expect(bridge2.lines[0]).toBe('대화방 1/1 · 위아래: 이동 · 탭: 열기')

    // A new message in 모임방 raises updatedAt above hiddenUpdatedAt → hidden entry is removed and the room returns.
    const roomAUpdated = {
      ...roomA,
      unread: 1,
      updatedAt: t0 + 300_000,
      messages: [...roomA.messages, { sender: '민수', text: '새 메시지', time: t0 + 300_000 }],
    }
    await postState([roomAUpdated, roomB, roomC], t0 + 300_000)
    await waitFor(() => bridge2.content.includes('모임방'), 4000, 'room back after new message')
    expect(controller2.getStatus().roomsCount).toBe(2)
    expect(bridge2.lines[2]).toContain('▶ 모임방')
    await waitFor(
      () => JSON.parse(store.data.kakaoHiddenRooms).모임방 === undefined,
      2000,
      'hidden entry pruned for 모임방',
    )
    expect(JSON.parse(store.data.kakaoHiddenRooms)).toEqual({ 동호회: t0 + 30_000 })
    expect(bridge2.content).not.toContain('동호회')

    // A new message in 동호회 also restores it; the hidden map is now empty.
    const roomCUpdated = {
      ...roomC,
      updatedAt: t0 + 360_000,
      messages: [...roomC.messages, { sender: '철수', text: '동호회 새 메시지', time: t0 + 360_000 }],
    }
    await postState([roomAUpdated, roomB, roomCUpdated], t0 + 360_000)
    await waitFor(() => bridge2.content.includes('동호회'), 4000, '동호회 back after new message')
    expect(controller2.getStatus().roomsCount).toBe(3)
    await waitFor(() => store.data.kakaoHiddenRooms === '{}', 2000, 'hidden map empty')

    // applySettings resets the hidden map in memory and in storage.
    bridge2.emit(RING_LONG_PRESS)
    await waitFor(() => controller2.getStatus().screen === 'confirm_hide', 2000, 'confirm again before applySettings')
    await waitFor(() => bridge2.content.includes('▶ 아니요'), 2000, 'confirm rendered before applySettings')
    bridge2.emit(RING_SCROLL_BOTTOM)
    await waitFor(() => bridge2.content.includes('▶ 네'), 2000, '네 selected before applySettings')
    bridge2.emit(TAP)
    await waitFor(() => !bridge2.content.includes('동호회'), 2000, 'hide again before applySettings')
    expect(Object.keys(JSON.parse(store.data.kakaoHiddenRooms))).toContain('동호회')
    await controller2.applySettings(settings)
    await waitFor(() => bridge2.content.includes('동호회'), 4000, 'hidden map reset on applySettings')
    expect(controller2.getStatus().roomsCount).toBe(3)
    expect(store.data.kakaoHiddenRooms).toBe('{}')
  })

  it('accelerates rapid same-direction list scrolling (1→2→3 rows) and resets on direction change or a pause', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 23, 8, 0).getTime()
    const rooms = Array.from({ length: 15 }, (_, i) => ({
      id: `방${i + 1}`,
      name: `방${i + 1}`,
      memberCount: 3,
      unread: 1,
      updatedAt: t0 - i * 60_000,
      canReply: true,
      messages: [{ sender: '민수', text: `${i + 1}번 방 메시지`, time: t0 - i * 60_000 }],
    }))
    const blob = await encryptText(JSON.stringify({ v: 1, updatedAt: t0, rooms }), CONTENT_PASS)
    expect((await api(server.base, 'POST', '/kakao/state', { blob })).status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('▶ 방1'), 4000, 'room list')

    // Three swipes within 350 ms (1 → 2 → 3 rows): 방1 → 방2 → 방4 → 방7.
    bridge.emit(SCROLL_BOTTOM)
    bridge.emit(SCROLL_BOTTOM)
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방7'), 2000, 'accelerated to 방7')
    expect(bridge.lines[0]).toBe('대화방 7/15 · 위아래: 이동 · 탭: 열기')

    // A direction change always moves exactly one row (방7 → 방6).
    bridge.emit(SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 방6'), 2000, 'direction change moves one row to 방6')

    // A pause longer than 350 ms resets the streak: one more swipe moves one row (방6 → 방5), not two.
    await sleep(380)
    bridge.emit(SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 방5'), 2000, 'pause resets to one row (방5)')

    // Switching direction and swiping fast again climbs 1 → 2 → 3: 방5 → 방6 → 방8 → 방11 → 방14.
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방6'), 2000, 'direction change back to 방6')
    bridge.emit(SCROLL_BOTTOM)
    bridge.emit(SCROLL_BOTTOM)
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방14'), 2000, 'accelerated to 방14')
    expect(bridge.lines[0]).toBe('대화방 14/15 · 위아래: 이동 · 탭: 열기')

    // Reaching the end clamps at the last room.
    bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방15'), 2000, 'clamped on 방15')
    expect(bridge.lines[0]).toBe('대화방 15/15 · 위아래: 이동 · 탭: 열기')
  }, 15000)

  it('handles R1 ring scroll events delivered through sysEvent (TOUCH_EVENT_FROM_RING) and counts a combined sys+text event once', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 23, 8, 0).getTime()
    const rooms = Array.from({ length: 8 }, (_, i) => ({
      id: `방${i + 1}`,
      name: `방${i + 1}`,
      memberCount: 3,
      unread: 1,
      updatedAt: t0 - i * 60_000,
      canReply: true,
      messages: [{ sender: '민수', text: `${i + 1}번 방 메시지`, time: t0 - i * 60_000 }],
    }))
    const blob = await encryptText(JSON.stringify({ v: 1, updatedAt: t0, rooms }), CONTENT_PASS)
    expect((await api(server.base, 'POST', '/kakao/state', { blob })).status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('▶ 방1'), 4000, 'room list')

    // R1 ring swipe down/up arrives through sysEvent (eventSource TOUCH_EVENT_FROM_RING).
    bridge.emit(RING_SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방2'), 2000, 'ring sysEvent scroll down to 방2')
    await sleep(380)
    bridge.emit(RING_SCROLL_TOP)
    await waitFor(() => bridge.content.includes('▶ 방1'), 2000, 'ring sysEvent scroll up to 방1')

    // An event carrying both sysEvent and textEvent scroll counts only once.
    await sleep(380)
    const combined = { sysEvent: { eventType: 2, eventSource: 2 }, textEvent: { eventType: 2 } }
    bridge.emit(combined)
    await waitFor(() => bridge.content.includes('▶ 방2'), 2000, 'combined scroll to 방2')
    await sleep(80)
    expect(bridge.content).toContain('▶ 방2')
    // Second combined event within 350 ms = 2nd same-direction swipe = 2 rows → 방4
    // (counting the same event twice would have moved 2+3 rows to 방7).
    bridge.emit(combined)
    await waitFor(() => bridge.content.includes('▶ 방4'), 2000, 'combined scroll to 방4 once')
    await sleep(80)
    expect(bridge.content).toContain('▶ 방4')
  }, 15000)

  it('shows up to 30 rooms in the list (expanded from 20)', async () => {
    const server = await startRelay()
    cleanups.push(() => server.close())

    const t0 = new Date(2026, 11, 23, 8, 0).getTime()
    const rooms = Array.from({ length: 35 }, (_, i) => ({
      id: `방${i + 1}`,
      name: `방${i + 1}`,
      memberCount: 3,
      unread: 1,
      updatedAt: t0 - i * 60_000,
      canReply: true,
      messages: [{ sender: '민수', text: `${i + 1}번 방 메시지`, time: t0 - i * 60_000 }],
    }))
    const blob = await encryptText(JSON.stringify({ v: 1, updatedAt: t0, rooms }), CONTENT_PASS)
    expect((await api(server.base, 'POST', '/kakao/state', { blob })).status).toBe(200)

    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: server.base, accessKey: ACCESS_KEY, contentPass: CONTENT_PASS },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(() => bridge.content.includes('방1'), 4000, 'room list')
    // Only 30 rooms are listed even though 35 arrived from the relay.
    expect(controller.getStatus().roomsCount).toBe(35)
    expect(bridge.lines[0]).toBe('대화방 1/30 · 위아래: 이동 · 탭: 열기')

    // Walk the cursor to the 30th room: the 31st+ rooms stay outside the list.
    for (let i = 0; i < 29; i += 1) bridge.emit(SCROLL_BOTTOM)
    await waitFor(() => bridge.content.includes('▶ 방30'), 4000, 'cursor on 방30')
    expect(bridge.lines[0]).toBe('대화방 30/30 · 위아래: 이동 · 탭: 열기')
    bridge.emit(SCROLL_BOTTOM)
    await new Promise((r) => setTimeout(r, 80))
    expect(bridge.content).toContain('▶ 방30')
    expect(bridge.content).not.toContain('방31')
  })

  it('shows the setup message when settings are incomplete', async () => {
    const bridge = new FakeBridge()
    const store = makeMemoryStore()
    const controller = new GlassesController({
      bridge: bridge as unknown as EvenAppBridge,
      store,
      settings: { serverUrl: 'https://example.com', accessKey: 'short', contentPass: '123' },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    expect(controller.getStatus().screen).toBe('setup')
    expect(bridge.content).toContain('설정이 필요합니다')
  })
})
