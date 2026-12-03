import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyControlState, conversationStates, stopThreadControl, type ControlState } from './conversationControl'
afterEach(() => { for (const key of Object.keys(conversationStates)) delete conversationStates[key]; vi.unstubAllGlobals() })
const state = (revision: number, activity: string, version = 1): ControlState => ({ threadId: 't', epoch: 'process', version, revision, activity, owner: { id: 'a', label: '网页' }, proof: { epoch: 'process', version, token: 'proof' }, turnId: null, transferring: false, desktopReleaseAvailable: false })
describe('current control snapshots', () => {
  it('does not let a late poll reintroduce a writer conflict after successful recheck', () => {
    applyControlState(state(1, 'external'))
    applyControlState(state(2, 'idle'))
    applyControlState(state(1, 'external'))
    expect(conversationStates.t.activity).toBe('idle')
  })
  it('does not restore stale proof after takeover even if its activity revision is higher', () => {
    applyControlState(state(3, 'running', 2))
    applyControlState(state(10, 'external', 1))
    expect(conversationStates.t.version).toBe(2)
  })
  it('refreshes control state before stopping when turnId/connectionId is not yet cached locally', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/codex-api/control/register') return { ok: true, json: async () => ({ data: { id: 'c1', key: 'k1', epoch: 'process' } }) }
      if (url === '/codex-api/control/state?threadId=t') {
        return { ok: true, json: async () => ({ data: { ...state(4, 'running', 2), turnId: 'turn-1', connectionId: 'conn-1' } }) }
      }
      if (url === '/codex-api/control/stop') {
        return { ok: true, json: async () => ({ data: { ...state(5, 'idle', 2), turnId: null, connectionId: 'conn-1' } }) }
      }
      throw new Error('Unexpected fetch: ' + url)
    })
    vi.stubGlobal('fetch', fetchMock)
    const stopped = await stopThreadControl('t', 'turn-1')
    expect(stopped.activity).toBe('idle')
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(['/codex-api/control/register', '/codex-api/control/state?threadId=t', '/codex-api/control/stop'])
  })
})
