import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExtensionCatalog, localPluginListParams } from './extensionCatalog'

afterEach(() => vi.useRealTimers())

describe('installed extension reads', () => {
  it('uses a local snapshot per workspace and coalesces reads across tabs', async () => {
    vi.useFakeTimers()
    let skills = ['existing']
    const rpc = vi.fn(async (method: string, _params: unknown) =>
      method === 'skills/list' ? skills : { marketplaces: [] })
    const catalog = new ExtensionCatalog({ rpc })
    const [a, b] = await Promise.all([catalog.read('C:/project'), catalog.read('C:/project')])
    expect(a).toBe(b)
    expect(a.skills).toEqual(['existing'])
    skills = ['changed']
    vi.advanceTimersByTime(30_000)
    expect((await catalog.read('C:/project')).skills).toEqual(['existing'])
    expect((await catalog.read('C:/project', true)).skills).toEqual(['changed'])
    await catalog.read('C:/project', true)
    await catalog.read('C:/other')
    vi.advanceTimersByTime(65_000)
    await catalog.read('C:/project')
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(
      Array.from({ length: 4 }, () => ['plugin/installed', 'skills/list']).flat(),
    )
    expect(rpc).toHaveBeenCalledWith('plugin/installed', { cwds: ['C:/other'] })
  })

  it('reloads immediately after an installed extension changes and retries a failed read', async () => {
    let value = 'initial'
    const rpc = vi.fn(async (method: string) => {
      if (method !== 'skills/list') return { marketplaces: [] }
      if (value === 'fail') throw new Error('temporary failure')
      return [value]
    })
    const catalog = new ExtensionCatalog({ rpc })
    expect((await catalog.read()).skills).toEqual(['initial'])
    value = 'fail'
    catalog.invalidate()
    await expect(catalog.read()).rejects.toThrow('temporary failure')
    value = 'updated'
    expect((await catalog.read()).skills).toEqual(['updated'])
  })

  it('keeps a legacy full-marketplace RPC local, even with the old force flag', () => {
    expect(localPluginListParams(null)).toEqual({ marketplaceKinds: ['local'], forceRefetch: false })
    expect(localPluginListParams({
      cwds: ['C:/project'], marketplaceKinds: ['workspaceDirectory'], forceRefetch: true,
    })).toEqual({ cwds: ['C:/project'], marketplaceKinds: ['local'], forceRefetch: false })
  })
})
