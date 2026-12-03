import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { readStateSnapshot, replaceFileSnapshot } from './jsonState.js'

export class ControlError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}
export type ControlClient = { id: string; key: string; scope: string; label: string }
export type ControlProof = { epoch: string; version: number; token: string }
export type WriterReleaseState = { attemptId: string; connectionId: string; status: 'pending' | 'confirmed' | 'invalidated' }
type Entry = { version: number; revision: number; owner: ControlClient | null; token: string; heartbeat: number; activity: string; turnId: string | null; transferring: boolean; completedTurnId: string | null; executionSource: 'web' | 'desktop'; connectionId: string | null; writerRelease: WriterReleaseState | null; queue: { paused: boolean; reason: string; pendingMessageId: string | null } }
type Receipt = { id: string; scope: string; threadId: string; hash: string; state: 'pending' | 'completed' | 'rejected'; result?: unknown; at: number; queueMessageId?: string; queueTurnId?: string }
export function controlCookieScope(cookie: string): string {
  const portal = cookie.match(/(?:^|;\s*)portal_session=([^;]+)/)?.[1]
  const access = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  return createHash('sha256').update(portal ?? access ?? 'local').digest('hex')
}
const reject = (message = '此对话的控制权已改变。请查看最新状态，并明确点击“接管并检查写入”。消息未发送。'): never => { throw new ControlError('control_conflict', message) }

/** Browser control is independent of the OS writer lock. Never kill a desktop process here. */
export class ConversationControl {
  readonly epoch = randomUUID()
  private readonly clients = new Map<string, ControlClient>()
  private readonly clientSeen = new Map<string, number>()
  private readonly entrySeen = new Map<string, number>()
  private readonly entries = new Map<string, Entry>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly receipts = new Map<string, Receipt>()
  private readonly receiptsByThread = new Map<string, Set<Receipt>>()
  private readonly receiptsByQueuedId = new Map<string, Set<Receipt>>()
  private readonly pendingReceipts = new Map<string, Receipt>()
  private terminalCount = 0
  private minTerminalAt = Number.POSITIVE_INFINITY
  private ready: Promise<void> | null = null
  private logTail: Promise<void> = Promise.resolve()
  private logRecords = 0
  constructor(private readonly ledgerPath: string, private readonly now = Date.now, private readonly leaseMs = 30_000) {}

  register(scope: string, label: string): ControlClient {
    this.pruneIdle()
    if (this.clients.size >= 512) throw new ControlError('control_capacity', '终端过多，请重启网页服务后重连。')
    const client = { id: randomUUID(), key: randomBytes(32).toString('hex'), scope, label: label.slice(0, 40) || '网页终端' }
    this.clients.set(client.id, client)
    this.clientSeen.set(client.id, this.now())
    return client
  }
  authenticate(id: string, key: string, scope: string): ControlClient {
    const client = this.clients.get(id)
    if (!client || client.key !== key || client.scope !== scope) throw new ControlError('control_client_expired', '网页服务已重启或登录身份已改变，请刷新页面重新连接。')
    this.clientSeen.set(id, this.now())
    return client
  }
  private entry(threadId: string): Entry {
    if (!threadId || threadId.length > 200) throw new ControlError('control_invalid', '无效的对话 ID。')
    let entry = this.entries.get(threadId)
    if (!entry) {
      this.pruneIdle()
      if (this.entries.size >= 4096) throw new ControlError('control_capacity', '会话控制容量已满，请重启网页服务。')
      entry = { version: 0, revision: 0, owner: null, token: '', heartbeat: 0, activity: 'unknown', turnId: null, transferring: false, completedTurnId: null, executionSource: 'web', connectionId: null, writerRelease: null, queue: { paused: true, reason: '请明确继续队列', pendingMessageId: null } }
      this.entries.set(threadId, entry)
    }
    this.entrySeen.set(threadId, this.now())
    if (entry.owner && !entry.transferring && this.now() - entry.heartbeat >= this.leaseMs) {
      entry.owner = null; entry.token = ''; entry.version++
    }
    return entry
  }
  private trackReceipt(receipt: Receipt) {
    const old = this.receipts.get(receipt.id)
    if (old) {
      this.untrackReceipt(old)
    }
    this.receipts.set(receipt.id, receipt)
    let threadSet = this.receiptsByThread.get(receipt.threadId)
    if (!threadSet) {
      threadSet = new Set()
      this.receiptsByThread.set(receipt.threadId, threadSet)
    }
    threadSet.add(receipt)
    if (receipt.queueMessageId) {
      const qKey = 'queued-' + createHash('sha256').update(receipt.queueMessageId).digest('hex')
      let qSet = this.receiptsByQueuedId.get(qKey)
      if (!qSet) {
        qSet = new Set()
        this.receiptsByQueuedId.set(qKey, qSet)
      }
      qSet.add(receipt)
    }
    if (receipt.state === 'pending') {
      this.pendingReceipts.set(receipt.id, receipt)
    } else {
      this.terminalCount += 1
      if (receipt.at < this.minTerminalAt) {
        this.minTerminalAt = receipt.at
      }
    }
  }
  private untrackReceipt(receipt: Receipt) {
    this.receipts.delete(receipt.id)
    const threadSet = this.receiptsByThread.get(receipt.threadId)
    if (threadSet) {
      threadSet.delete(receipt)
      if (threadSet.size === 0) this.receiptsByThread.delete(receipt.threadId)
    }
    if (receipt.queueMessageId) {
      const qKey = 'queued-' + createHash('sha256').update(receipt.queueMessageId).digest('hex')
      const qSet = this.receiptsByQueuedId.get(qKey)
      if (qSet) {
        qSet.delete(receipt)
        if (qSet.size === 0) this.receiptsByQueuedId.delete(qKey)
      }
    }
    if (receipt.state === 'pending') {
      this.pendingReceipts.delete(receipt.id)
    } else {
      this.terminalCount = Math.max(0, this.terminalCount - 1)
    }
  }
  private pruneIdle() {
    const now = this.now()
    const protectedThreads = new Set<string>()
    for (const r of this.pendingReceipts.values()) {
      protectedThreads.add(r.threadId)
    }
    for (const [id, e] of this.entries) {
      if (e.transferring || this.tails.has(id) || protectedThreads.has(id) || ['running', 'approval'].includes(e.activity)) continue
      if (now - (this.entrySeen.get(id) ?? now) < 86400000) continue
      this.entries.delete(id); this.entrySeen.delete(id)
    }
    const owners = new Set([...this.entries.values()].filter(e => e.transferring || ['running', 'approval'].includes(e.activity) || now - e.heartbeat < this.leaseMs).map(e => e.owner?.id))
    for (const id of this.clients.keys()) {
      if (!owners.has(id) && now - (this.clientSeen.get(id) ?? now) >= 86400000) { this.clients.delete(id); this.clientSeen.delete(id) }
    }
  }
  private pruneReceipts() {
    const cutoff = this.now() - 30 * 86400000
    if (this.terminalCount <= 10000 && this.minTerminalAt > cutoff) return
    const terminal: Receipt[] = []
    for (const r of this.receipts.values()) {
      if (r.state !== 'pending') terminal.push(r)
    }
    terminal.sort((a, b) => b.at - a.at)
    let nextMinTerminalAt = Number.POSITIVE_INFINITY
    for (let i = 0; i < terminal.length; i++) {
      const r = terminal[i]!
      if (i >= 10000 || r.at <= cutoff) {
        this.untrackReceipt(r)
      } else if (r.at < nextMinTerminalAt) {
        nextMinTerminalAt = r.at
      }
    }
    this.minTerminalAt = nextMinTerminalAt
  }
  status(threadId: string, client: ControlClient) {
    const e = this.entry(threadId)
    return { threadId, epoch: this.epoch, version: e.version, revision: e.revision, owner: e.owner ? { id: e.owner.id, label: e.owner.label } : null,
      activity: e.activity, turnId: e.turnId, transferring: e.transferring, desktopReleaseAvailable: false, executionSource: e.executionSource,
      connectionId: e.connectionId, writerRelease: e.writerRelease, queue: e.queue,
      proof: e.owner?.id === client.id ? { epoch: this.epoch, version: e.version, token: e.token } : null }
  }
  serial<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(threadId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(action)
    this.tails.set(threadId, next)
    void next.finally(() => { if (this.tails.get(threadId) === next) this.tails.delete(threadId) }).catch(() => undefined)
    return next
  }
  async claim(threadId: string, client: ControlClient, epoch: string, version: number, takeover: boolean,
    stop?: () => Promise<void>) {
    return this.serial(threadId, async () => {
      const e = this.entry(threadId)
      if (epoch !== this.epoch || version !== e.version) reject()
      if (e.owner && e.owner.id !== client.id && !takeover) reject()
      if (stop) {
        e.transferring = true; e.revision++
        try { await stop() } catch (error) { if (!(error instanceof ControlError && error.code === 'stop_target_changed')) e.activity = 'unknown'; throw error } finally { e.transferring = false; e.revision++ }
      }
      e.version++; e.owner = client; e.token = randomBytes(32).toString('hex'); e.heartbeat = this.now()
      return this.status(threadId, client)
    })
  }
  private verify(threadId: string, client: ControlClient, proof: ControlProof | null): Entry {
    const e = this.entry(threadId)
    if (!proof || proof.epoch !== this.epoch || proof.version !== e.version || proof.token !== e.token || e.owner?.id !== client.id) reject()
    return e
  }
  heartbeat(threadId: string, client: ControlClient, proof: ControlProof | null) {
    this.verify(threadId, client, proof).heartbeat = this.now()
    return this.status(threadId, client)
  }
  async release(threadId: string, client: ControlClient, proof: ControlProof | null, releaseIdle: () => Promise<unknown>) {
    return this.serial(threadId, async () => {
      const e = this.verify(threadId, client, proof)
      e.owner = null; e.token = ''; e.version++
      // Active tasks and pending approvals keep running. Only release our own idle writer.
      if (e.activity !== 'running' && e.activity !== 'approval') await releaseIdle()
      return this.status(threadId, client)
    })
  }
  async mutate<T>(threadId: string, client: ControlClient, proof: ControlProof | null, action: () => Promise<T>, touch = true) {
    return this.serial(threadId, async () => { const e = this.verify(threadId, client, proof); if (touch) e.heartbeat = this.now(); return action() })
  }
  activity(threadId: string, activity: string, turnId: string | null = null) {
    const e = this.entry(threadId)
    if (activity === 'idle' && turnId && e.turnId && e.turnId !== turnId && ['running', 'approval'].includes(e.activity)) return
    if (activity === 'running' && turnId && e.completedTurnId === turnId) return
    if (activity === 'idle' && turnId) e.completedTurnId = turnId
    e.revision++
    e.activity = activity
    e.turnId = activity === 'idle' ? null : (activity === 'approval' || activity === 'running') && !turnId ? e.turnId : turnId
  }
  connection(threadId: string, connectionId: string | null) {
    const e = this.entry(threadId)
    if (e.connectionId === connectionId) return
    e.connectionId = connectionId; e.activity = 'unknown'; e.turnId = null; e.completedTurnId = null; e.revision++
    if (e.writerRelease) e.writerRelease = { ...e.writerRelease, status: 'invalidated' }
  }
  hostChanged() { for (const id of this.entries.keys()) this.connection(id, null) }
  runtime(threadId: string) { const e = this.entry(threadId); return { activity: e.activity, turnId: e.turnId, connectionId: e.connectionId, completedTurnId: e.completedTurnId } }
  writerRelease(threadId: string, result: WriterReleaseState) { const e = this.entry(threadId); e.writerRelease = result; e.revision++ }
  queue(threadId: string, state: Partial<Entry['queue']> & { count?: number }) { const e = this.entry(threadId); e.queue = { ...e.queue, ...state }; e.revision++ }
  executionSource(threadId: string, source: 'web' | 'desktop') {
    const e = this.entry(threadId)
    if (e.executionSource !== source) { e.executionSource = source; e.revision++ }
  }
  private loadReceipts() {
    return this.ready ??= readFile(this.ledgerPath, 'utf8').then((text) => {
      for (const line of text.split('\n')) {
        try { const receipt = JSON.parse(line) as Receipt; if (receipt.id) { this.trackReceipt(receipt); this.logRecords++ } } catch { /* incomplete last record stays uncertain */ }
      }
      this.pruneReceipts()
    }).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
  }
  private async persist(receipt: Receipt) {
    this.trackReceipt(receipt)
    const next = this.logTail.then(async () => {
      await mkdir(dirname(this.ledgerPath), { recursive: true })
      await appendFile(this.ledgerPath, JSON.stringify(receipt) + '\n', { encoding: 'utf8', mode: 0o600, flush: true })
      this.logRecords++
      this.pruneReceipts()
      if (this.logRecords > Math.max(1000, this.receipts.size * 2)) {
        const snapshot = await readStateSnapshot(this.ledgerPath)
        await replaceFileSnapshot(this.ledgerPath, snapshot, [...this.receipts.values()].map(r => JSON.stringify(r)).join('\n') + '\n')
        this.logRecords = this.receipts.size
      }
    })
    this.logTail = next.catch(() => undefined)
    await next
  }
  async receipt(id: string, client: ControlClient) {
    await this.loadReceipts()
    const receipt = this.receipts.get(id)
    return receipt?.scope === client.scope ? receipt : null
  }
  async queueReceipt(id: string, threadId: string, client: ControlClient) {
    await this.loadReceipts()
    const matched = new Map<string, Receipt>()
    const direct = this.receipts.get(id)
    if (direct) matched.set(direct.id, direct)
    const queued = this.receiptsByQueuedId.get(id)
    if (queued) {
      for (const r of queued) matched.set(r.id, r)
    }
    if (matched.size === 0) return null
    let hasPending = false
    let hasCompleted = false
    for (const receipt of matched.values()) {
      if (receipt.threadId !== threadId || receipt.scope !== client.scope) return { state: 'unavailable' }
      if (receipt.state === 'pending') hasPending = true
      else if (receipt.state === 'completed') hasCompleted = true
    }
    return { state: hasPending ? 'pending' : hasCompleted ? 'completed' : 'rejected' }
  }
  async acceptedQueueMessageIds(threadId: string, client: ControlClient) {
    await this.loadReceipts()
    const accepted = new Set<string>()
    const threadReceipts = this.receiptsByThread.get(threadId)
    if (threadReceipts) {
      for (const receipt of threadReceipts) {
        if (receipt.scope === client.scope && receipt.state === 'completed' && receipt.queueMessageId) {
          accepted.add(receipt.queueMessageId)
        }
      }
    }
    return accepted
  }
  async pendingQueueReceipts(threadId: string, client: ControlClient) {
    await this.loadReceipts()
    const pending: Array<{ id: string; messageId?: string }> = []
    const threadReceipts = this.receiptsByThread.get(threadId)
    if (threadReceipts) {
      for (const receipt of threadReceipts) {
        if (receipt.scope === client.scope && receipt.state === 'pending' && (/^queued-[a-f0-9]{64}$/.test(receipt.id) || receipt.queueMessageId)) {
          pending.push({ id: receipt.id, ...(receipt.queueMessageId ? { messageId: receipt.queueMessageId } : {}) })
        }
      }
    }
    return pending
  }
  /** Journal acceptance before touching the executor; ambiguous delivery is never resent. */
  async sendOnce(threadId: string, client: ControlClient, proof: ControlProof | null, id: string, params: unknown, action: () => Promise<unknown>) {
    return this.serial(threadId, () => { this.verify(threadId, client, proof).heartbeat = this.now(); return this.journalSend(threadId, client, proof, id, params, action) })
  }
  /** Called by the queue processor only while mutate() holds the same thread serial lock. */
  async journalSend(threadId: string, client: ControlClient, proof: ControlProof | null, id: string, params: unknown, action: () => Promise<unknown>, queueMessageId?: string) {
      if (!/^[a-zA-Z0-9-]{16,100}$/.test(id)) throw new ControlError('control_invalid', '发送请求缺少唯一编号。')
      this.verify(threadId, client, proof)
      await this.loadReceipts()
      this.pruneReceipts()
      const hash = createHash('sha256').update(JSON.stringify(params)).digest('hex')
      const old = this.receipts.get(id)
      if (old) {
        if (old.scope !== client.scope || old.threadId !== threadId || old.hash !== hash) reject('发送编号与原消息不匹配。')
        if (old.state === 'completed') return old.result
        throw new ControlError('delivery_uncertain', '此消息已有发送记录。请先核对最新历史，确认是否已执行；不会自动重复发送。')
      }
      if (this.pendingReceipts.size >= 10000) throw new ControlError('control_capacity', '未确认的发送记录过多，请先核对发送结果。')
      const receipt: Receipt = { id, scope: client.scope, threadId, hash, state: 'pending', at: this.now(), ...(queueMessageId ? { queueMessageId, queueTurnId: (params as { expectedTurnId: string }).expectedTurnId } : {}) }
      await this.persist(receipt)
      let result: unknown
      try { result = await action() } catch (error) {
        // A transport timeout may have created a turn. Keep pending rather than declare rejection.
        const preflightRejected = error instanceof ControlError && ['request_not_sent', 'control_turn_changed', 'desktop_thread_busy', 'desktop_bridge_unavailable', 'desktop_operation_unsupported'].includes(error.code)
        if (preflightRejected || /already has an active writer|thread not found|invalid (?:params|argument)|unsupported/iu.test(String(error))) await this.persist({ ...receipt, state: 'rejected' })
        throw error
      }
      const turn = (result as { turn?: { id?: string; status?: string } })?.turn
      const turnId = (result as { turnId?: string })?.turnId
      await this.persist({ ...receipt, state: 'completed', result: typeof turnId === 'string' ? { turnId } : { turn: turn ? { id: turn.id, status: turn.status } : null } })
      return result
  }
}
