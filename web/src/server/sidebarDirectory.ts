import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readStateSnapshot, replaceFileSnapshot, serializeFileUpdate } from './jsonState.js'
import type { SidebarData, SidebarDelta, SidebarReply } from '../shared/sidebarDirectory.js'

const FRESH_MS = 3500
const MAX_DISK_AGE_MS = 60 * 60 * 1000
const REVISIONS = 6

type Snapshot = { scope: string; revision: string; savedAt: number; data: SidebarData }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function difference(before: SidebarData, after: SidebarData): SidebarDelta {
  const prior = new Map(before.threads.map(entry => [entry.id, entry]))
  const listed = new Set(after.threads.map(entry => entry.id))
  const order = [...listed]
  return {
    upsert: after.threads.filter(entry => JSON.stringify(prior.get(entry.id)) !== JSON.stringify(entry)),
    remove: before.threads.filter(entry => !listed.has(entry.id)).map(entry => entry.id),
    ...(order.some((id, index) => before.threads[index]?.id !== id) ? { order } : {}),
    nextCursor: after.nextCursor,
    ...(digest(before.roots) !== digest(after.roots) ? { roots: after.roots } : {}),
    ...(digest(before.titles) !== digest(after.titles) ? { titles: after.titles } : {}),
  }
}

export function createSidebarDirectory(home: string, load: () => Promise<SidebarData>) {
  const file = join(home, 'webui-sidebar-v2.json')
  let latest: Snapshot | undefined
  let disk: Promise<Snapshot | undefined> | undefined
  let refresh: Promise<Snapshot | undefined> | undefined
  let invalidation = 0
  let lastAttempt = 0
  let freshUntil = 0
  let savedDiskAt = 0
  const revisions = new Map<string, Snapshot>()

  async function scope(): Promise<string> {
    try {
      const auth = await stat(join(home, 'auth.json'), { bigint: true })
      return digest([home, String(auth.ino), String(auth.size), String(auth.mtimeNs)])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return digest([home])
      throw error
    }
  }

  async function readDisk(): Promise<Snapshot | undefined> {
    try {
      const entry = JSON.parse(await readFile(file, 'utf8')) as Snapshot
      if (typeof entry.scope !== 'string' || !Number.isFinite(entry.savedAt)
        || Date.now() - entry.savedAt > MAX_DISK_AGE_MS || !Array.isArray(entry.data?.threads)
        || !entry.data.titles?.titles || digest(entry.data) !== entry.revision) return
      return entry
    } catch {
      return undefined
    }
  }

  function remember(snapshot: Snapshot): void {
    latest = snapshot
    revisions.delete(snapshot.revision)
    revisions.set(snapshot.revision, snapshot)
    if (revisions.size > REVISIONS) revisions.delete(revisions.keys().next().value!)
  }

  async function currentScope(): Promise<string> {
    const active = await scope()
    if (latest && latest.scope !== active) {
      latest = undefined
      revisions.clear()
      freshUntil = 0
      lastAttempt = 0
      savedDiskAt = 0
      invalidation++
    }
    return active
  }

  function refreshFor(active: string): Promise<Snapshot | undefined> {
    if (refresh) return refresh.then(value => value?.scope === active ? value : undefined)
    const generation = invalidation
    lastAttempt = Date.now()
    refresh = (async () => {
      const data = await load()
      if (generation !== invalidation || await scope() !== active) return
      const snapshot = { scope: active, revision: digest(data), savedAt: Date.now(), data }
      const previous = latest
      remember(snapshot)
      freshUntil = Date.now() + FRESH_MS
      if (previous?.revision !== snapshot.revision || snapshot.savedAt - savedDiskAt > 5 * 60 * 1000) {
        void serializeFileUpdate(file, async () => {
          if (latest?.scope !== active) return
          await replaceFileSnapshot(file, await readStateSnapshot(file), JSON.stringify(snapshot))
          savedDiskAt = snapshot.savedAt
        }).catch(() => {})
      }
      return snapshot
    })().catch(() => undefined).finally(() => { refresh = undefined })
    return refresh
  }

  async function read(since: string | null, fresh: boolean, force = false): Promise<SidebarReply | undefined> {
    const active = await currentScope()
    if (!latest) {
      const stored = await (disk ??= readDisk())
      if (!latest && stored?.scope === active) {
        remember(stored)
        savedDiskAt = stored.savedAt
      }
    }
    if (force) {
      await refresh
      invalidate()
    }
    if (!latest || (fresh && Date.now() >= freshUntil && (refresh || Date.now() - lastAttempt >= 1000))) {
      await refreshFor(active)
    }
    const snapshot = latest
    if (!snapshot || snapshot.scope !== active) return
    const flags = { revision: snapshot.revision, refresh: Date.now() >= freshUntil }
    if (since === snapshot.revision) return { ...flags, kind: 'unchanged' }
    const baseline = since ? revisions.get(since) : undefined
    if (baseline?.scope === active) return { ...flags, kind: 'delta', base: baseline.revision, patch: difference(baseline.data, snapshot.data) }
    return { ...flags, kind: 'full', data: snapshot.data }
  }

  function invalidate(): void {
    freshUntil = 0
    lastAttempt = 0
    invalidation++
  }

  return {
    read,
    invalidate,
    warm: () => read(null, true).catch(() => undefined),
  }
}
