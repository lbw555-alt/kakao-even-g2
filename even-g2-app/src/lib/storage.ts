import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { DEFAULT_SERVER_URL, STORAGE_KEYS, type Settings } from './protocol'

/**
 * Minimal storage interface: the real Even App bridge in the glasses WebView,
 * or a browser localStorage fallback for `vite dev` / the simulator preview.
 */
export interface StorageBackend {
  get(key: string): Promise<string>
  set(key: string, value: string): Promise<void>
}

export function bridgeStorage(bridge: EvenAppBridge): StorageBackend {
  return {
    get: (key) => bridge.getLocalStorage(key).catch(() => ''),
    set: async (key, value) => {
      const ok = await bridge.setLocalStorage(key, value)
      if (!ok) throw new Error(`저장 실패: ${key}`)
    },
  }
}

export function browserStorage(): StorageBackend {
  return {
    get: async (key) => {
      try {
        return window.localStorage.getItem(key) ?? ''
      } catch {
        return ''
      }
    },
    set: async (key, value) => {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        /* ignore quota errors in preview */
      }
    },
  }
}

export async function loadSettings(store: StorageBackend): Promise<Settings> {
  const [serverUrl, accessKey, contentPass] = await Promise.all([
    store.get(STORAGE_KEYS.serverUrl),
    store.get(STORAGE_KEYS.accessKey),
    store.get(STORAGE_KEYS.contentPass),
  ])
  return {
    serverUrl: serverUrl || '',
    accessKey: accessKey || '',
    contentPass: contentPass || '',
  }
}

export async function saveSettings(store: StorageBackend, settings: Settings): Promise<void> {
  await Promise.all([
    store.set(STORAGE_KEYS.serverUrl, settings.serverUrl.trim().replace(/\/+$/, '')),
    store.set(STORAGE_KEYS.accessKey, settings.accessKey.trim()),
    store.set(STORAGE_KEYS.contentPass, settings.contentPass),
  ])
}

export function defaultServerUrl(): string {
  const fromEnv = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_DEFAULT_SERVER_URL
  return fromEnv || DEFAULT_SERVER_URL
}

export async function loadCursor(
  store: StorageBackend,
): Promise<{ cursor: number; stateVersion: number; epoch: string }> {
  const [cursorRaw, versionRaw, epoch] = await Promise.all([
    store.get(STORAGE_KEYS.cursor),
    store.get(STORAGE_KEYS.stateVersion),
    store.get(STORAGE_KEYS.epoch),
  ])
  // Without a known server epoch the saved cursor may belong to an old process
  // whose sequence/state counters restarted, so start clean.
  if (!epoch) return { cursor: 0, stateVersion: 0, epoch: '' }
  const cursor = Number.parseInt(cursorRaw || '0', 10)
  const stateVersion = Number.parseInt(versionRaw || '0', 10)
  return {
    cursor: Number.isFinite(cursor) ? cursor : 0,
    stateVersion: Number.isFinite(stateVersion) ? stateVersion : 0,
    epoch,
  }
}

export async function saveCursor(
  store: StorageBackend,
  cursor: number,
  stateVersion: number,
  epoch?: string,
): Promise<void> {
  await Promise.all([
    store.set(STORAGE_KEYS.cursor, String(cursor)),
    store.set(STORAGE_KEYS.stateVersion, String(stateVersion)),
    ...(epoch !== undefined ? [store.set(STORAGE_KEYS.epoch, epoch)] : []),
  ])
}

export async function saveEpoch(store: StorageBackend, epoch: string): Promise<void> {
  await store.set(STORAGE_KEYS.epoch, epoch)
}

/** Rooms hidden from the glasses list on demand: roomId -> the room's updatedAt when hidden. */
export type HiddenRoomsMap = Record<string, number>

export async function loadHiddenRooms(store: StorageBackend): Promise<HiddenRoomsMap> {
  const raw = await store.get(STORAGE_KEYS.hiddenRooms)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: HiddenRoomsMap = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[id] = value
    }
    return out
  } catch {
    return {}
  }
}

export async function saveHiddenRooms(store: StorageBackend, hiddenRooms: HiddenRoomsMap): Promise<void> {
  await store.set(STORAGE_KEYS.hiddenRooms, JSON.stringify(hiddenRooms))
}
