import { expect, it, vi, afterEach } from 'vitest'
import { getAvailableModelIds, getCurrentModelConfig, setCodexSpeedMode, startThreadTurn } from './codexGateway'
import { modelCapabilities } from './modelCapabilities'
import { withControlRequests } from './controlTestFixture'

afterEach(() => vi.unstubAllGlobals())

it('reads all visible pages and prefers the model service tier over a legacy speed hint', async () => {
  const rpc = vi.fn(async (_: unknown, init: RequestInit | undefined) => {
    const { params } = JSON.parse(String(init?.body))
    return Response.json({ result: params.cursor === 'more'
      ? { data: [{ id: 'future', displayName: 'New model', serviceTiers: [{ id: 'priority', description: '2x speed, increased usage' }] }, { id: 'legacy', additionalSpeedTiers: ['fast'] }] }
      : { data: [{ id: 'hidden', hidden: true }, { id: 'plain', serviceTiers: [], additionalSpeedTiers: ['fast'] }], nextCursor: 'more' } })
  })
  vi.stubGlobal('fetch', rpc)
  expect(await getAvailableModelIds({ includeProviderModels: false })).toEqual(['plain', 'future', 'legacy'])
  expect(modelCapabilities.future).toMatchObject({ displayName: 'New model', fastTier: 'priority', fastDescription: '2x speed, increased usage' })
  expect(modelCapabilities.legacy?.fastTier).toBe('fast')
  expect(modelCapabilities.plain?.fastTier).toBeUndefined()
  expect(rpc).toHaveBeenCalledTimes(2)
})

it('round trips the desktop priority preference and explicitly resets a resumed turn to standard', async () => {
  const sent: any[] = []
  vi.stubGlobal('fetch', withControlRequests(async (_, init) => {
    const { method, params } = JSON.parse(String(init?.body))
    sent.push({ method, params })
    return Response.json({ result: { config: { service_tier: 'priority' }, turn: { id: 't' } } })
  }))
  expect((await getCurrentModelConfig()).speedMode).toBe('fast')
  await setCodexSpeedMode('fast')
  expect(sent.at(-1).params.edits).toEqual([{ keyPath: 'service_tier', value: 'priority', mergeStrategy: 'upsert' }])
  await setCodexSpeedMode('standard')
  expect(sent.at(-1).params.edits).toEqual([{ keyPath: 'service_tier', value: 'default', mergeStrategy: 'upsert' }])
  for (const tier of ['priority', 'default'] as const) {
    await startThreadTurn('settings-test', 'test', [], 'future', undefined, undefined, [], undefined, tier)
    expect(sent.at(-1).params.serviceTier).toBe(tier)
  }
})
