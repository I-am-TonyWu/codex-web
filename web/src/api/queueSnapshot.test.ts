import { afterEach, beforeEach, expect, it, vi } from 'vitest'
beforeEach(() => { vi.resetModules(); vi.stubGlobal('navigator', { userAgent: 'test' }) })
afterEach(() => vi.unstubAllGlobals())
it('does not let a stale queue read reset the save baseline after a newer write', async () => {
  let release!: (response: Response) => void
  const patches: unknown[] = [], json = (data: unknown) => new Response(JSON.stringify({ data }))
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (input.endsWith('/register')) return json({ id: 'A', key: 'key' })
    if (input.includes('/control/')) return json({ threadId: 't', epoch: 'e', version: 1, owner: { id: 'A' }, proof: { epoch: 'e', version: 1, token: 'token' } })
    if (init?.method === 'PUT') { patches.push(JSON.parse(String(init.body)).patch); return new Response('{}') }
    return new Promise<Response>(resolve => { release = resolve })
  }))
  const api = await import('./codexGateway')
  const stale = api.getThreadQueueState()
  await vi.waitFor(() => expect(release).toBeDefined())
  await api.setThreadQueueState({ t: [{ id: 'A', text: 'A', imageUrls: [], skills: [], fileAttachments: [], collaborationMode: 'default' }] })
  release(json({})); await stale
  await api.setThreadQueueState({})
  expect(patches).toHaveLength(2)
  expect(patches[1]).toEqual({ t: [] })
})
