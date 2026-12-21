import './styles.css'
import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { GlassesController, type ControllerStatusSnapshot } from './glasses/controller'
import { RelayClient } from './lib/api'
import { isSettingsComplete, type Settings } from './lib/protocol'
import { SettingsView } from './settings'
import {
  bridgeStorage,
  browserStorage,
  defaultServerUrl,
  loadSettings,
  saveSettings,
  type StorageBackend,
} from './lib/storage'

function hasFlutterHandler(): boolean {
  const w = window as unknown as { flutter_inappwebview?: { callHandler?: unknown } }
  return typeof w.flutter_inappwebview?.callHandler === 'function'
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge_timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

async function bootstrap(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) return

  let bridge: EvenAppBridge | null = null
  if (hasFlutterHandler()) {
    try {
      bridge = await withTimeout(waitForEvenAppBridge(), 5000)
    } catch (err) {
      console.warn('[kakao] Even app bridge not ready', err)
    }
  }
  const preview = bridge === null
  const store: StorageBackend = bridge ? bridgeStorage(bridge) : browserStorage()
  let settings: Settings = await loadSettings(store)

  let controller: GlassesController | null = null
  let lastControllerStatus: ControllerStatusSnapshot | null = null
  let view: SettingsView

  const refreshServerStatus = async () => {
    if (!isSettingsComplete(settings)) {
      view.setStatus({
        server: 'unconfigured',
        serverDetail: '설정을 저장하면 연결 상태를 확인합니다.',
        tabletOnline: null,
        tabletLastSeen: null,
      })
      return
    }
    view.setStatus({ server: 'checking' })
    try {
      const client = new RelayClient(settings.serverUrl, settings.accessKey)
      const status = await client.getStatus()
      view.setStatus({
        server: 'ok',
        serverDetail: '연결됨',
        tabletOnline: Boolean(status.bridgeOnline),
        tabletLastSeen: status.bridgeLastSeen ?? null,
      })
    } catch (err) {
      const message = (err as Error)?.message ?? '서버에 연결할 수 없습니다.'
      view.setStatus({
        server: 'error',
        serverDetail: message,
        tabletOnline: false,
        tabletLastSeen: null,
      })
    }
    if (lastControllerStatus) {
      view.setStatus({
        glassesScreen: lastControllerStatus.screen,
        lastPollAt: lastControllerStatus.lastPollAt,
        lastError: lastControllerStatus.lastError,
      })
    }
  }

  view = new SettingsView({
    root,
    preview,
    initialSettings: settings,
    defaultServerUrl: defaultServerUrl(),
    onSave: async (next) => {
      await saveSettings(store, next)
      settings = await loadSettings(store)
      if (controller) await controller.applySettings(settings)
      lastControllerStatus = null
    },
    onRefresh: () => {
      void refreshServerStatus()
    },
  })

  if (controller === null && bridge) {
    controller = new GlassesController({
      bridge,
      store,
      settings,
      onStatus: (snapshot) => {
        lastControllerStatus = snapshot
        view.setStatus({
          glassesScreen: snapshot.screen,
          lastPollAt: snapshot.lastPollAt,
          lastError: snapshot.lastError,
          tabletOnline: snapshot.lastPollAt ? snapshot.bridgeOnline : undefined,
        })
      },
    })
    await controller.start()
  }

  await refreshServerStatus()
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void refreshServerStatus()
  }, 10_000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshServerStatus()
  })
  window.addEventListener('beforeunload', () => controller?.stop())
}

void bootstrap()
