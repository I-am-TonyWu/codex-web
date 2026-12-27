import { applySidebarReply, type SidebarData, type SidebarReply } from '../shared/sidebarDirectory'
import { accessHistoryCache, historyCacheHasPages } from './historyCache'
import { takeInitialRead } from './startupReads'

const CACHE_ID = 'workspace-sidebar'
type Snapshot = { revision: string; data: SidebarData }

declare global {
  interface Window { codexSidebarDirectory?: boolean }
}

let current: Snapshot | undefined
let requestVersion = 0

export function supportsSidebarDirectory(): boolean {
  return typeof window !== 'undefined' && window.codexSidebarDirectory === true
}

async function requestSidebar(since?: string, fresh?: boolean, force?: boolean): Promise<SidebarReply | undefined> {
  const params = new URLSearchParams()
  if (since) params.set('since', since)
  if (fresh) params.set('fresh', '1')
  if (force) params.set('force', '1')
  const response = await fetch('/api/v2/sidebar?' + params, { cache: 'no-store', priority: fresh && !force ? 'low' : 'auto' })
  if (response.ok) return response.json() as Promise<SidebarReply>
}

export async function fetchSidebarDirectory(
  options: { fresh?: boolean; force?: boolean } = {},
  onCached?: (snapshot: Snapshot) => void,
): Promise<(Snapshot & { refresh: boolean }) | undefined> {
  const version = ++requestVersion
  try {
    const old = current
    const stored = old ? undefined : accessHistoryCache<Snapshot>(CACHE_ID, 'latest')
    const early = !options.fresh && !options.force ? takeInitialRead<SidebarReply>('sidebar') : undefined
    // An empty database needs no key or decryption before the first full request.
    const saved = !old && !early && !options.force && await historyCacheHasPages()
      ? (await stored)?.cached?.value
      : undefined
    const cached = typeof saved?.revision === 'string' && saved.revision
      && Array.isArray(saved.data?.threads) && saved.data.titles?.titles ? saved : undefined
    if (version !== requestVersion) return
    if (cached) onCached?.(cached)

    const baseline = old ?? cached
    const fresh = options.fresh || Boolean(baseline)
    let reply = (await early) ?? await requestSidebar(baseline?.revision, fresh, options.force)
    if (!reply) return
    let snapshot = applySidebarReply(baseline, reply)
    if (!snapshot && baseline) {
      reply = await requestSidebar(undefined, fresh)
      if (!reply) return
      snapshot = applySidebarReply(undefined, reply)
    }
    if (!snapshot || version !== requestVersion) return
    current = snapshot
    if (old?.revision === snapshot.revision) return { ...old, refresh: reply.refresh }
    const confirmed = snapshot
    void (stored ?? accessHistoryCache<Snapshot>(CACHE_ID, 'latest')).then(access => {
      if (access && version === requestVersion && access.cached?.revision !== confirmed.revision) {
        access.save(confirmed, confirmed.revision)
      }
    })
    return { ...snapshot, refresh: reply.refresh }
  } catch {
    return undefined
  }
}
