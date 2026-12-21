import type { CmdResponse, GlassesPollResponse, RelayStatus } from './protocol'

export class RelayError extends Error {
  status: number
  code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'RelayError'
    this.status = status
    this.code = code
  }
}

export interface PollOptions {
  cursor: number
  stateVersion: number
  waitMs?: number
  signal?: AbortSignal
}

function linkAbort(external: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort(external?.reason ?? new Error('aborted'))
  if (external) {
    if (external.aborted) onAbort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('request_timeout')), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

export class RelayClient {
  readonly baseUrl: string
  private readonly accessKey: string

  constructor(serverUrl: string, accessKey: string) {
    this.baseUrl = serverUrl.trim().replace(/\/+$/, '')
    this.accessKey = accessKey.trim()
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
    const { signal, cleanup } = linkAbort(init.signal ?? undefined, timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-access-key': this.accessKey,
          ...(init.headers ?? {}),
        },
        signal,
      })
      const text = await res.text()
      let json: any = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }
      if (!res.ok) {
        const code = json && typeof json.error === 'string' ? json.error : undefined
        throw new RelayError(res.status, this.describeError(res.status, code), code)
      }
      if (json === null) throw new RelayError(res.status, '서버 응답을 해석할 수 없습니다.')
      return json as T
    } catch (err) {
      if (err instanceof RelayError) throw err
      if (init.signal?.aborted) throw err
      if ((err as Error)?.name === 'AbortError' || /request_timeout/.test(String((err as Error)?.message))) {
        throw new RelayError(0, '서버 응답 시간이 초과되었습니다.', 'timeout')
      }
      throw new RelayError(0, '서버에 연결할 수 없습니다.', 'network')
    } finally {
      cleanup()
    }
  }

  private describeError(status: number, code?: string): string {
    if (status === 401) return '서버 비밀번호가 맞지 않습니다.'
    if (status === 413) return '전송할 데이터가 너무 큽니다.'
    if (status === 404) return '서버 주소가 올바르지 않습니다.'
    if (status >= 500) return '서버 내부 오류가 발생했습니다.'
    return code ? `요청 실패 (${code})` : `요청 실패 (HTTP ${status})`
  }

  async pollGlasses(opts: PollOptions): Promise<GlassesPollResponse> {
    const { cursor, stateVersion, waitMs = 25_000, signal } = opts
    const params = new URLSearchParams({
      role: 'glasses',
      wait: String(Math.max(0, Math.min(25_000, waitMs))),
      cursor: String(cursor),
      stateVersion: String(stateVersion),
    })
    return this.request<GlassesPollResponse>(`/kakao/poll?${params.toString()}`, { method: 'GET', signal }, 35_000)
  }

  async postCmd(type: 'send' | 'stt', blob: string): Promise<CmdResponse> {
    return this.request<CmdResponse>(
      '/kakao/cmd',
      { method: 'POST', body: JSON.stringify({ type, blob }) },
      20_000,
    )
  }

  async getStatus(): Promise<RelayStatus> {
    return this.request<RelayStatus>('/kakao/status', { method: 'GET' }, 10_000)
  }

  async getWidget(): Promise<{ summary: string; bridgeOnline: boolean; bridgeLastSeen?: number | null; totalUnread?: number }> {
    return this.request('/kakao/widget', { method: 'GET' }, 10_000)
  }

  async health(): Promise<{ ok: boolean; service: string; version: string }> {
    // /health is public; still fine to call via the same base URL.
    return this.request('/health', { method: 'GET' }, 10_000)
  }
}
