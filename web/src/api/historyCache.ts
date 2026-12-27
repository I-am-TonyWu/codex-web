import { takeInitialRead } from './startupReads'

const PREFERENCE = 'codex-web-local.cache-history.v1'
const REVISION_HINTS = 'codex-web-local.history-revisions.v1'
const DATABASE = 'codex-web-history-v1'
const MAX_PAGE_BYTES = 2 * 1024 * 1024
const MAX_BYTES = 32 * 1024 * 1024
const MAX_PAGES = 96
const MAX_AGE = 30 * 24 * 60 * 60 * 1000
const encode = new TextEncoder()
const decode = new TextDecoder()

type Page = { id: string; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; savedAt: number }
type IndexEntry = { id: string; bytes: number; accessedAt: number }
type Cached<T> = { value: T; revision?: string }
type Access<T> = { cached?: Cached<T>; save: (value: T, revision?: string) => void }

let database: Promise<IDBDatabase> | undefined
let key: Promise<{ cryptoKey: CryptoKey; scope: string } | undefined> | undefined

function preference(): string {
  if (typeof window === 'undefined') return ''
  try { return localStorage.getItem(PREFERENCE) ?? '' } catch { return '' }
}

export function historyCacheEnabled(): boolean {
  return Boolean(preference())
}

export function historyCacheSupported(): boolean {
  return typeof indexedDB !== 'undefined' && typeof crypto !== 'undefined' && !!crypto.subtle
}

function openDatabase(): Promise<IDBDatabase> {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('pages', { keyPath: 'id' })
      request.result.createObjectStore('index', { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('History cache database is blocked'))
  }).catch(error => {
    database = undefined
    throw error
  })
}

export async function historyCacheHasPages(): Promise<boolean> {
  if (!historyCacheEnabled() || !historyCacheSupported()) return false
  try {
    const db = await openDatabase()
    return await new Promise<boolean>((resolve, reject) => {
      const request = db.transaction('pages').objectStore('pages').openKeyCursor()
      request.onsuccess = () => resolve(request.result !== null)
      request.onerror = () => reject(request.error)
    })
  } catch {
    return false
  }
}

function fetchKey(): Promise<{ cryptoKey: CryptoKey; scope: string } | undefined> {
  return key ??= (async () => {
    const url = '/api/v2/history-cache/access'
    const early = takeInitialRead<{ key?: string }>('historyCache')
    const response = early ? null : await fetch(url, {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    })
    const material = early ? await early : response?.ok ? await response.json() as { key?: string } : null
    if (!material?.key || !/^[\w-]{43}$/.test(material.key)) return undefined
    const raw = Uint8Array.from(atob(material.key.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0))
    const [cryptoKey, scope] = await Promise.all([
      crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
      digest(raw),
    ])
    return { cryptoKey, scope }
  })().catch(() => undefined).then(value => {
    if (!value) key = undefined
    return value
  })
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function clearHistoryCache(): Promise<void> {
  if (!historyCacheSupported()) return
  if (historyCacheEnabled()) localStorage.setItem(PREFERENCE, crypto.randomUUID())
  localStorage.removeItem(REVISION_HINTS)
  const db = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(['pages', 'index'], 'readwrite')
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
    transaction.objectStore('pages').clear()
    transaction.objectStore('index').clear()
  })
}

export async function setHistoryCacheEnabled(enabled: boolean): Promise<void> {
  if (enabled) {
    if (!historyCacheSupported() || !await fetchKey()) throw new Error('History cache is unavailable')
    await openDatabase()
    localStorage.setItem(PREFERENCE, crypto.randomUUID())
  } else {
    localStorage.removeItem(PREFERENCE)
    await clearHistoryCache()
  }
}

function readPage(db: IDBDatabase, id: string): Promise<Page | undefined> {
  return new Promise((resolve, reject) => {
    const request = db.transaction('pages').objectStore('pages').get(id)
    request.onsuccess = () => resolve(request.result as Page | undefined)
    request.onerror = () => reject(request.error)
  })
}

function retainPage(db: IDBDatabase, page: Page | undefined, entry: IndexEntry, onSaved?: () => void): void {
  const transaction = db.transaction(['pages', 'index'], 'readwrite')
  if (onSaved) transaction.oncomplete = onSaved
  const pages = transaction.objectStore('pages')
  const index = transaction.objectStore('index')
  if (page) pages.put(page)
  index.put(entry)
  const request = index.getAll()
  request.onsuccess = () => {
    const recent = (request.result as IndexEntry[]).sort((a, b) => b.accessedAt - a.accessedAt)
    let bytes = 0
    recent.forEach((row, order) => {
      bytes += row.bytes
      if (order >= MAX_PAGES || bytes > MAX_BYTES || Date.now() - row.accessedAt > MAX_AGE) {
        pages.delete(row.id)
        index.delete(row.id)
      }
    })
  }
}

function rememberRevision(id: string, revision: string): void {
  try {
    const hints = JSON.parse(localStorage.getItem(REVISION_HINTS) ?? '[]') as [string, string][]
    const next = [[id, revision], ...hints.filter(([key]) => key !== id)].slice(0, MAX_PAGES)
    localStorage.setItem(REVISION_HINTS, JSON.stringify(next))
  } catch {
    // Revision hints only let the HTML prefetch reuse an already-saved page.
  }
}

export async function accessHistoryCache<T>(threadId: string, pageKey: string): Promise<Access<T> | undefined> {
  const generation = preference()
  if (!generation || !historyCacheSupported()) return
  try {
    const [material, db] = await Promise.all([fetchKey(), openDatabase()])
    if (!material || preference() !== generation) return
    const id = await digest(encode.encode(JSON.stringify([material.scope, generation, threadId, pageKey])))
    const additionalData = encode.encode(id)
    const existing = await readPage(db, id)
    let cached: Cached<T> | undefined
    if (existing && Date.now() - existing.savedAt <= MAX_AGE) {
      try {
        const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: existing.iv, additionalData }, material.cryptoKey, existing.data)
        cached = JSON.parse(decode.decode(plaintext)) as Cached<T>
        if (preference() === generation) retainPage(db, undefined, { id, bytes: existing.data.byteLength, accessedAt: Date.now() })
      } catch {
        // A fresh response can replace a damaged local page.
      }
    }
    if (preference() !== generation) return
    return {
      cached,
      save: (value, revision) => {
        window.setTimeout(() => {
          void (async () => {
            const plaintext = encode.encode(JSON.stringify({ value, revision }))
            if (plaintext.byteLength > MAX_PAGE_BYTES || preference() !== generation) return
            const iv = crypto.getRandomValues(new Uint8Array(12))
            const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, material.cryptoKey, plaintext)
            // Keep this digest aligned with the document's history prefetch.
            const hint = pageKey === 'latest' && revision
              ? await digest(encode.encode(JSON.stringify([generation, threadId])))
              : undefined
            if (preference() !== generation) return
            const savedAt = Date.now()
            retainPage(db, { id, iv, data, savedAt }, { id, bytes: data.byteLength, accessedAt: savedAt }, () => {
              if (hint && revision && preference() === generation) rememberRevision(hint, revision)
            })
          })().catch(() => {})
        }, 0)
      },
    }
  } catch {
    return undefined
  }
}
