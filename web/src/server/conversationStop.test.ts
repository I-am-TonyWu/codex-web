import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopConfirmedTurn } from './conversationStop'

function fixture() {
  let connection = 'host-1', turnId: string | null = 'R2', activity = 'running'
  let active: string | null = 'R2', finished: string | null = null
  const listeners = new Set<(event: { method: string; params: unknown }) => void>()
  const rpc = vi.fn(async (method: string) => method === 'thread/read' ? { thread: { status: { type: active ? 'active' : 'idle' }, turns: active ? [{ id: active, status: 'inProgress' }] : finished ? [{ id: finished, status: 'completed' }] : [] } } : {})
  const host = { rpc, connectionId: () => connection, onNotification: (listener: (event: { method: string; params: unknown }) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
  const state = () => ({ activity, turnId, connectionId: connection, completedTurnId: finished })
  const complete = (id: string, source = connection) => {
    if (id === active && source === connection) { active = null; finished = id; turnId = null; activity = 'idle' }
    for (const listener of listeners) listener({ method: 'turn/completed', params: { threadId: 'T', turn: { id }, webConnectionId: source } })
  }
  return { host, state, complete, listeners, changeTurn: () => { turnId = active = 'R3' }, changeHost: () => { connection = 'host-2' } }
}
const target = { threadId: 'T', expectedTurnId: 'R2', expectedConnectionId: 'host-1' }
afterEach(() => vi.useRealTimers())
describe('confirmed stop boundary', () => {
  it('recognizes a naturally completed target without issuing an interrupt', async () => {
    const f = fixture(); f.complete('R2')
    await stopConfirmedTurn(target, f.host, f.state)
    expect(f.host.rpc.mock.calls.filter(([m]) => m === 'turn/interrupt')).toHaveLength(0)
  })
  it('waits past an old completion and the ACK, then accepts only the target terminal state', async () => {
    const f = fixture()
    let settled = false
    const run = stopConfirmedTurn(target, f.host, f.state).then(() => { settled = true })
    await vi.waitFor(() => expect(f.host.rpc.mock.calls.some(([m]) => m === 'turn/interrupt')).toBe(true))
    f.complete('R1'); f.complete('R2', 'previous-host')
    await Promise.resolve()
    expect(settled).toBe(false)
    f.complete('R2'); await run
    expect(settled).toBe(true); expect(f.listeners.size).toBe(0)
  })
  it.each(['turn', 'host'])('does not interrupt a stale %s confirmation', async changed => {
    const f = fixture()
    if (changed === 'turn') f.changeTurn(); else f.changeHost()
    await expect(stopConfirmedTurn(target, f.host, f.state)).rejects.toMatchObject({ code: 'stop_target_changed' })
    expect(f.host.rpc.mock.calls.filter(([m]) => m === 'turn/interrupt')).toHaveLength(0)
  })
  it('does not stop a new turn that starts during preflight reading', async () => {
    const f = fixture(), ordinary = f.host.rpc.getMockImplementation()!
    f.host.rpc.mockImplementation(async method => { if (method === 'thread/read') f.changeTurn(); return ordinary(method) })
    await expect(stopConfirmedTurn(target, f.host, f.state)).rejects.toMatchObject({ code: 'stop_target_changed' })
    expect(f.host.rpc.mock.calls.filter(([m]) => m === 'turn/interrupt')).toHaveLength(0)
  })
  it('keeps ACK-only stops unconfirmed on timeout', async () => {
    vi.useFakeTimers()
    const f = fixture(), run = stopConfirmedTurn(target, f.host, f.state, 100)
    const checked = expect(run).rejects.toMatchObject({ code: 'control_unknown' })
    await vi.advanceTimersByTimeAsync(101); await checked
    expect(f.state()).toMatchObject({ turnId: 'R2', activity: 'running' }); expect(f.listeners.size).toBe(0)
  })
  it('rejects handoff when another turn starts before final confirmation', async () => {
    const f = fixture(), run = stopConfirmedTurn(target, f.host, f.state)
    const checked = expect(run).rejects.toMatchObject({ code: 'stop_target_changed' })
    await vi.waitFor(() => expect(f.host.rpc.mock.calls.some(([m]) => m === 'turn/interrupt')).toBe(true))
    f.complete('R2'); f.changeTurn(); await checked
  })
})
