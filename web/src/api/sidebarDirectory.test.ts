import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SidebarData, SidebarReply } from '../shared/sidebarDirectory'

const { accessHistoryCache, historyCacheHasPages, takeInitialRead } = vi.hoisted(() => ({
  accessHistoryCache: vi.fn(),
  historyCacheHasPages: vi.fn(),
  takeInitialRead: vi.fn(),
}))

vi.mock('./historyCache', () => ({ accessHistoryCache, historyCacheHasPages }))
vi.mock('./startupReads', () => ({ takeInitialRead }))

const savedData: SidebarData = {
  threads: [{ id: 'saved-thread' }],
  nextCursor: null,
  roots: {},
  titles: { titles: {}, order: [] },
}
const saved = { revision: 'saved', data: savedData }
const full: SidebarReply = { kind: 'full', refresh: false, revision: 'server', data: savedData }

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  accessHistoryCache.mockResolvedValue(undefined)
  historyCacheHasPages.mockResolvedValue(false)
})

afterEach(() => vi.unstubAllGlobals())

describe('sidebar startup cache', () => {
  it('publishes the readable snapshot before requesting and applying a background delta', async () => {
    historyCacheHasPages.mockResolvedValue(true)
    const save = vi.fn()
    accessHistoryCache.mockResolvedValue({ cached: { value: saved, revision: saved.revision }, save })
    const onCached = vi.fn()
    const delta: SidebarReply = {
      kind: 'delta', base: saved.revision, revision: 'updated', refresh: false,
      patch: { upsert: [{ id: 'new-thread' }], remove: ['saved-thread'], nextCursor: null },
    }
    const fetch = vi.fn(async () => {
      expect(onCached).toHaveBeenCalledExactlyOnceWith(saved)
      return Response.json(delta)
    })
    vi.stubGlobal('fetch', fetch)

    const { fetchSidebarDirectory } = await import('./sidebarDirectory')
    const result = await fetchSidebarDirectory({}, onCached)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/v2/sidebar?since=saved&fresh=1', { cache: 'no-store', priority: 'low' },
    )
    expect(result).toEqual({ revision: 'updated', data: { ...savedData, threads: [{ id: 'new-thread' }] }, refresh: false })
    expect(save).toHaveBeenCalledWith({ revision: 'updated', data: result?.data }, 'updated')
  })

  it('verifies an in-memory revision in one request without reopening encrypted storage', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(full))
      .mockResolvedValueOnce(Response.json({ kind: 'unchanged', revision: full.revision, refresh: false }))
    vi.stubGlobal('fetch', fetch)
    const { fetchSidebarDirectory } = await import('./sidebarDirectory')
    const initial = await fetchSidebarDirectory()
    const next = await fetchSidebarDirectory()
    expect(next?.data).toBe(initial?.data)
    expect(fetch).toHaveBeenLastCalledWith('/api/v2/sidebar?since=server&fresh=1', { cache: 'no-store', priority: 'low' })
    expect(accessHistoryCache).toHaveBeenCalledTimes(1)
  })

  it('starts one full request for an empty database while the key request is pending', async () => {
    let resolveStorage!: (value: { save: ReturnType<typeof vi.fn> }) => void
    const storage = new Promise<{ save: ReturnType<typeof vi.fn> }>(resolve => { resolveStorage = resolve })
    accessHistoryCache.mockReturnValue(storage)
    const fetch = vi.fn().mockResolvedValue(Response.json(full))
    vi.stubGlobal('fetch', fetch)
    const onCached = vi.fn()

    const { fetchSidebarDirectory } = await import('./sidebarDirectory')
    expect(await fetchSidebarDirectory({}, onCached)).toMatchObject({ revision: full.revision })
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v2/sidebar?', { cache: 'no-store', priority: 'auto' })
    expect(onCached).not.toHaveBeenCalled()
    const save = vi.fn()
    resolveStorage({ save })
    await storage
    expect(save).toHaveBeenCalledWith({ revision: full.revision, data: savedData }, full.revision)
  })

  it('requests one full list when no snapshot is readable for the active scope', async () => {
    historyCacheHasPages.mockResolvedValue(true)
    accessHistoryCache.mockResolvedValue({ save: vi.fn() })
    const fetch = vi.fn().mockResolvedValue(Response.json(full))
    vi.stubGlobal('fetch', fetch)
    const onCached = vi.fn()

    const { fetchSidebarDirectory } = await import('./sidebarDirectory')
    await fetchSidebarDirectory({}, onCached)
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v2/sidebar?', { cache: 'no-store', priority: 'auto' })
    expect(onCached).not.toHaveBeenCalled()
  })

  it('reuses the document full request when the cache is off', async () => {
    takeInitialRead.mockReturnValue(Promise.resolve(full))
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    const { fetchSidebarDirectory } = await import('./sidebarDirectory')
    expect(await fetchSidebarDirectory()).toMatchObject({ revision: full.revision })
    expect(fetch).not.toHaveBeenCalled()
    expect(historyCacheHasPages).not.toHaveBeenCalled()
  })
})
