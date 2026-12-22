import { formatTimeSeconds } from './lib/format'
import { validateSettings, type Settings } from './lib/protocol'

export interface SettingsStatus {
  server: 'checking' | 'ok' | 'error' | 'unconfigured'
  serverDetail: string
  tabletOnline: boolean | null
  tabletLastSeen: number | null
  glassesScreen: string
  lastPollAt: number | null
  lastError: string | null
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function screenLabel(screen: string): string {
  switch (screen) {
    case 'loading':
      return '연결 중'
    case 'setup':
      return '설정 필요'
    case 'list':
      return '대화방 목록 표시 중'
    case 'confirm_hide':
      return '방 삭제 확인 중'
    case 'room':
      return '대화 보기 표시 중'
    case 'menu':
      return '답장 메뉴 표시 중'
    case 'recording':
      return '음성 녹음 중'
    case 'stt_wait':
      return '음성 인식 대기 중'
    case 'stt_confirm':
      return '음성 답장 확인 중'
    case 'sending':
      return '전송 중'
    case 'result':
      return '결과 표시 중'
    case 'error':
      return '오류 표시 중'
    default:
      return screen
  }
}

export class SettingsView {
  private root: HTMLElement
  private preview: boolean
  private onSave: (settings: Settings) => Promise<void>
  private onRefresh: () => void
  private status: SettingsStatus = {
    server: 'unconfigured',
    serverDetail: '설정을 저장하면 연결 상태를 확인합니다.',
    tabletOnline: null,
    tabletLastSeen: null,
    glassesScreen: 'setup',
    lastPollAt: null,
    lastError: null,
  }
  private saveMessage: { text: string; error: boolean } = { text: '', error: false }
  private busy = false

  constructor(options: {
    root: HTMLElement
    preview: boolean
    initialSettings: Settings
    defaultServerUrl: string
    onSave: (settings: Settings) => Promise<void>
    onRefresh: () => void
  }) {
    this.root = options.root
    this.preview = options.preview
    this.onSave = options.onSave
    this.onRefresh = options.onRefresh
    this.render(options.initialSettings, options.defaultServerUrl)
  }

  private render(initial: Settings, defaultServerUrl: string): void {
    const serverUrlValue = initial.serverUrl || defaultServerUrl
    this.root.innerHTML = `
      <header class="app-header">
        <h1>G2 카카오톡 알림</h1>
        <span class="badge">v0.3.7 · 알림 보기 + 답장</span>
      </header>
      ${
        this.preview
          ? `<div class="banner">브라우저 미리보기 모드입니다. Even 앱 WebView 밖에서는 설정 저장과 서버 연결 확인만 동작합니다.</div>`
          : ''
      }
      <section class="card" aria-live="polite">
        <h2>연결 상태</h2>
        <div class="status-row">
          <span class="status-label">중계 서버</span>
          <span class="status-value" id="st-server">확인 중…</span>
        </div>
        <div class="status-row">
          <span class="status-label">태블릿</span>
          <span class="status-value" id="st-tablet">확인 중…</span>
        </div>
        <div class="status-row">
          <span class="status-label">안경 화면</span>
          <span class="status-value" id="st-screen">—</span>
        </div>
        <div class="status-row">
          <span class="status-label">마지막 통신</span>
          <span class="status-value" id="st-poll">—</span>
        </div>
        <div class="status-row" id="st-error-row" style="display:none">
          <span class="status-label">최근 오류</span>
          <span class="status-value err" id="st-error"></span>
        </div>
      </section>
      <section class="card">
        <h2>연결 설정</h2>
        <form id="settings-form" novalidate>
          <div class="field">
            <label for="in-server">서버 주소</label>
            <input id="in-server" name="serverUrl" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(serverUrlValue)}" placeholder="https://kakao-even-g2-relay.onrender.com" />
            <div class="hint">Render에 배포한 중계 서버 주소 (끝에 / 없이)</div>
            <div class="error" id="err-serverUrl"></div>
          </div>
          <div class="field">
            <label for="in-access">서버 비밀번호</label>
            <input id="in-access" name="accessKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(initial.accessKey)}" placeholder="12자 이상" minlength="12" />
            <div class="hint">Render 환경변수 <code>ACCESS_KEY</code> 값과 같아야 합니다. 위젯도 이 값을 씁니다.</div>
            <div class="error" id="err-accessKey"></div>
          </div>
          <div class="field">
            <label for="in-pass">내용 암호</label>
            <input id="in-pass" name="contentPass" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(initial.contentPass)}" placeholder="8자 이상" minlength="8" />
            <div class="hint">태블릿 브리지 앱에 입력하는 값과 정확히 같아야 합니다. 대화 내용은 이 암호로만 암호화됩니다.</div>
            <div class="error" id="err-contentPass"></div>
          </div>
          <div class="actions">
            <button type="submit" class="primary" id="btn-save">저장하고 연결</button>
            <button type="button" id="btn-refresh">상태 새로고침</button>
          </div>
          <div class="save-message" id="save-message"></div>
        </form>
      </section>
      <section class="card help">
        <details>
          <summary>처음 준비하는 순서</summary>
          <ol>
            <li>태블릿에 <code>android-bridge</code> APK를 설치하고, 서버 주소 · 서버 비밀번호 · 내용 암호를 똑같이 입력한 뒤 <b>알림 접근 허용</b>, <b>마이크 권한</b>, <b>배터리 최적화 제외</b>를 켜고 서비스를 시작합니다.</li>
            <li>이 앱에 같은 세 값을 입력하고 <b>저장하고 연결</b>을 누릅니다. 태블릿 상태가 <b>연결됨</b>으로 바뀌는지 확인합니다.</li>
            <li>Even 앱 대시보드에 위젯을 추가하면 60초마다 방 이름 · 안 읽은 수 · 시각 요약을 보여 줍니다.</li>
            <li>안경에서 앱을 열면 대화방 목록이 나오고, 방을 탭해 들어가면 내용 · 빠른 답장(탭) · 음성 답장(링 길게 누르기)을 쓸 수 있습니다.</li>
          </ol>
        </details>
      </section>
      <div class="footer-note">대화 내용은 내용 암호로 암호화되어 중계 서버에 저장되지 않고 메모리에서만 전달됩니다.</div>
    `

    const form = this.root.querySelector<HTMLFormElement>('#settings-form')!
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      void this.handleSubmit()
    })
    this.root.querySelector<HTMLButtonElement>('#btn-refresh')!.addEventListener('click', () => this.onRefresh())
    this.applyStatus()
  }

  private readForm(): Settings {
    return {
      serverUrl: (this.root.querySelector<HTMLInputElement>('#in-server')?.value ?? '').trim(),
      accessKey: (this.root.querySelector<HTMLInputElement>('#in-access')?.value ?? '').trim(),
      contentPass: this.root.querySelector<HTMLInputElement>('#in-pass')?.value ?? '',
    }
  }

  private showErrors(errors: Record<string, string>): void {
    for (const field of ['serverUrl', 'accessKey', 'contentPass']) {
      const input = this.root.querySelector<HTMLInputElement>(`#in-${field === 'serverUrl' ? 'server' : field === 'accessKey' ? 'access' : 'pass'}`)
      const err = this.root.querySelector<HTMLDivElement>(`#err-${field}`)
      if (err) err.textContent = errors[field] ?? ''
      if (input) input.classList.toggle('invalid', Boolean(errors[field]))
    }
  }

  private async handleSubmit(): Promise<void> {
    if (this.busy) return
    const values = this.readForm()
    const result = validateSettings(values)
    this.showErrors(result.errors)
    if (!result.ok) {
      this.setSaveMessage('입력값을 확인해 주세요.', true)
      return
    }
    this.busy = true
    const button = this.root.querySelector<HTMLButtonElement>('#btn-save')
    if (button) button.disabled = true
    try {
      await this.onSave(values)
      this.setSaveMessage('저장했습니다. 안경에 연결을 시작합니다.', false)
      this.onRefresh()
    } catch (err) {
      this.setSaveMessage(`저장 실패: ${(err as Error).message}`, true)
    } finally {
      this.busy = false
      if (button) button.disabled = false
    }
  }

  private setSaveMessage(text: string, error: boolean): void {
    this.saveMessage = { text, error }
    const el = this.root.querySelector<HTMLDivElement>('#save-message')
    if (el) {
      el.textContent = text
      el.className = `save-message${error ? ' err' : ''}`
    }
  }

  setStatus(partial: Partial<SettingsStatus>): void {
    this.status = { ...this.status, ...partial }
    this.applyStatus()
  }

  private applyStatus(): void {
    const serverEl = this.root.querySelector<HTMLElement>('#st-server')
    if (serverEl) {
      if (this.status.server === 'ok') {
        serverEl.textContent = '연결됨'
        serverEl.className = 'status-value ok'
      } else if (this.status.server === 'checking') {
        serverEl.textContent = '확인 중…'
        serverEl.className = 'status-value'
      } else if (this.status.server === 'error') {
        serverEl.textContent = this.status.serverDetail
        serverEl.className = 'status-value err'
      } else {
        serverEl.textContent = '설정 필요'
        serverEl.className = 'status-value offline'
      }
    }

    const tabletEl = this.root.querySelector<HTMLElement>('#st-tablet')
    if (tabletEl) {
      if (this.status.tabletOnline === true) {
        tabletEl.textContent = '태블릿 연결됨'
        tabletEl.className = 'status-value ok'
      } else if (this.status.tabletOnline === false) {
        tabletEl.textContent = '태블릿이 꺼져 있음'
        tabletEl.className = 'status-value offline'
      } else {
        tabletEl.textContent = '확인 중…'
        tabletEl.className = 'status-value'
      }
    }

    const screenEl = this.root.querySelector<HTMLElement>('#st-screen')
    if (screenEl) screenEl.textContent = screenLabel(this.status.glassesScreen)

    const pollEl = this.root.querySelector<HTMLElement>('#st-poll')
    if (pollEl) {
      const parts: string[] = []
      if (this.status.tabletLastSeen) parts.push(`태블릿 ${formatTimeSeconds(this.status.tabletLastSeen)}`)
      if (this.status.lastPollAt) parts.push(`안경 ${formatTimeSeconds(this.status.lastPollAt)}`)
      pollEl.textContent = parts.length ? parts.join(' · ') : '아직 없음'
      pollEl.className = 'status-value'
    }

    const errRow = this.root.querySelector<HTMLElement>('#st-error-row')
    const errEl = this.root.querySelector<HTMLElement>('#st-error')
    if (errRow && errEl) {
      if (this.status.lastError) {
        errRow.style.display = ''
        errEl.textContent = this.status.lastError
      } else {
        errRow.style.display = 'none'
      }
    }

    if (this.saveMessage.text) {
      const el = this.root.querySelector<HTMLDivElement>('#save-message')
      if (el && el.textContent !== this.saveMessage.text) {
        el.textContent = this.saveMessage.text
        el.className = `save-message${this.saveMessage.error ? ' err' : ''}`
      }
    }
  }
}
