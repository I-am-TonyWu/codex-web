import { ControlError } from './conversationControl.js'

export type StopTarget = { threadId: string; expectedTurnId: string; expectedConnectionId: string }
type Event = { method: string; params: unknown }
type Host = {
  connectionId: (threadId: string) => string | null
  rpc: (method: string, params: unknown) => Promise<unknown>
  onNotification: (listener: (event: Event) => void) => () => void
}
const row = (value: unknown): Record<string, any> => value && typeof value === 'object' ? value as Record<string, any> : {}
const stale = () => new ControlError('stop_target_changed', '任务或执行宿主已改变，未停止其他任务。请刷新状态并重新确认。')

/** Bind a destructive stop to the host and turn the user actually confirmed. */
export async function stopConfirmedTurn(target: StopTarget, host: Host, state: () => { turnId: string | null; activity: string; connectionId: string | null; completedTurnId?: string | null }, timeoutMs = 15_000) {
  const { threadId, expectedTurnId, expectedConnectionId } = target
  if (!expectedTurnId || !expectedConnectionId) throw stale()
  const checkConnection = () => { if (host.connectionId(threadId) !== expectedConnectionId || state().connectionId !== expectedConnectionId) throw stale() }
  const read = async () => {
    checkConnection()
    const thread = row(row(await host.rpc('thread/read', { threadId, includeTurns: true })).thread)
    checkConnection()
    const turns = Array.isArray(thread.turns) ? thread.turns.map(row) : []
    const active = turns.filter(t => t.status === 'inProgress')
    if (active.some(t => t.id !== expectedTurnId)) throw stale()
    if (row(thread.status).type === 'notLoaded' || !['active', 'running', 'inProgress', 'idle', 'systemError'].includes(row(thread.status).type)) throw new ControlError('control_unknown', '尚未从执行宿主确认任务状态；未停止或接管。')
    return { active: active.some(t => t.id === expectedTurnId) || ['active', 'running', 'inProgress'].includes(row(thread.status).type), terminal: turns.some(t => t.id === expectedTurnId && ['completed', 'failed', 'interrupted'].includes(t.status)) }
  }
  checkConnection()
  const confirmed = state()
  const naturallyCompleted = confirmed.activity === 'idle' && confirmed.completedTurnId === expectedTurnId
  if (!naturallyCompleted && (confirmed.turnId !== expectedTurnId || !['running', 'approval'].includes(confirmed.activity))) throw stale()
  const before = await read()
  if (!before.active && (before.terminal || naturallyCompleted)) return
  if (!before.active) throw stale()
  let dispose = () => {}, matched = false
  const completed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ControlError('control_unknown', '停止结果待确认，控制权未转移。请刷新核对。')), timeoutMs)
    const unsubscribe = host.onNotification(event => {
      const p = row(event.params)
      if (event.method === 'turn/completed' && p.threadId === threadId && row(p.turn).id === expectedTurnId && p.webConnectionId === expectedConnectionId) { matched = true; resolve() }
    })
    dispose = () => { clearTimeout(timer); unsubscribe() }
  })
  void completed.catch(() => undefined)
  try {
    checkConnection()
    if (state().turnId !== expectedTurnId) throw stale()
    await host.rpc('turn/interrupt', { threadId, turnId: expectedTurnId })
    const afterAck = await read()
    if (!afterAck.active && afterAck.terminal) return
    if (!matched) await completed
    const after = await read()
    if (after.active || !matched && !after.terminal) throw new ControlError('control_unknown', '目标轮次终态尚未确认，控制权未转移。')
  } finally { dispose() }
}
