import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendQueueProcessor } from './codexAppServerBridge'
import { ConversationControl } from './conversationControl'

let home: string
let processor: BackendQueueProcessor | undefined
const threadId = 'queue-fixture'
const messages = ['first', 'second'].map(id => ({ id, text: id, imageUrls: [], skills: [], fileAttachments: [], collaborationMode: 'default' }))
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-queue-handoff-'))
  vi.stubEnv('CODEX_HOME', home)
  await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({ 'thread-queue-state': { [threadId]: messages } }))
})
afterEach(async () => { processor?.dispose(); processor = undefined; vi.useRealTimers(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }) })
async function setup(read: unknown, resumeFailure?: Error) {
  const control = new ConversationControl(join(home, 'receipts.jsonl'))
  const client = control.register('fixture', 'fixture')
  const initial = control.status(threadId, client)
  const owned = await control.claim(threadId, client, initial.epoch, initial.version, false)
  const rpc = vi.fn(async (method: string) => {
    if (method === 'thread/read') return read
    if (method === 'thread/resume' && resumeFailure) throw resumeFailure
    if (method === 'config/read') return { config: { model: 'fixture' } }
    if (method === 'turn/start') return { turn: { id: 'fixture-turn', status: 'inProgress' } }
    return {}
  })
  processor = new BackendQueueProcessor({ rpc, onNotification: () => () => undefined } as never, control)
  processor.authorize(threadId, client, owned.proof!)
  await processor.scheduleAllQueuedThreads(1000)
  return { rpc, control, client, proof: owned.proof! }
}
async function queued() { return JSON.parse(await readFile(join(home, '.codex-global-state.json'), 'utf8'))['thread-queue-state']?.[threadId] }

describe('queue ownership boundaries', () => {
  it('blocks B when an older version removed pending A from the persisted queue', async () => {
    const { rpc, control, client } = await setup({ thread: { status: { type: 'idle' } } })
    const id = 'queued-' + createHash('sha256').update(messages[0]!.id).digest('hex')
    await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({ 'thread-queue-state': { [threadId]: [messages[1]] } }))
    await writeFile(join(home, 'receipts.jsonl'), JSON.stringify({ id, threadId, scope: client.scope, hash: 'old-unknown-submission', state: 'pending', at: Date.now() }) + '\n')
    await processor!.refreshStatus(threadId, client)
    expect(control.status(threadId, client).queue).toMatchObject({ paused: true, pendingMessageId: id, count: 1 })
    await processor!.processThreadQueue(threadId)
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)
    expect((await queued()).map((m: { id: string }) => m.id)).toEqual(['second'])
  })
  it.each(['completed', 'rejected', 'other thread', 'other login', 'manual request'])('does not block a healthy queue for %s ledger state', async state => {
    const { rpc, control, client } = await setup({ thread: { status: { type: 'idle' } } })
    const id = 'queued-' + createHash('sha256').update(messages[0]!.id).digest('hex')
    const pending = { id: state === 'manual request' ? 'manual-request-000001' : id, threadId: state === 'other thread' ? 'other' : threadId, scope: state === 'other login' ? 'other-auth' : client.scope, hash: 'old-unknown-submission', state: 'pending', at: Date.now() }
    const rows = ['completed', 'rejected'].includes(state) ? [pending, { ...pending, state }] : [pending]
    await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({ 'thread-queue-state': { [threadId]: [messages[1]] } }))
    await writeFile(join(home, 'receipts.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    await processor!.refreshStatus(threadId, client)
    expect(control.status(threadId, client).queue.pendingMessageId).toBeNull()
    await processor!.processThreadQueue(threadId)
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    expect(await queued()).toBeUndefined()
  })
  it('removes an accepted message by ID even if the persistent order changed during submission', async () => {
    const { rpc } = await setup({ thread: { status: { type: 'idle' } } })
    const ordinary = rpc.getMockImplementation()!
    rpc.mockImplementation(async method => {
      if (method === 'turn/start') await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({ 'thread-queue-state': { [threadId]: [messages[1], messages[0], { ...messages[0], id: 'third' }] } }))
      return ordinary(method)
    })
    await processor!.processThreadQueue(threadId)
    expect((await queued()).map((m: { id: string }) => m.id)).toEqual(['second', 'third'])
  })
  it('retains the persistent head until the executor accepts it', async () => {
    const { rpc } = await setup({ thread: { status: { type: 'idle' } } })
    const ordinary = rpc.getMockImplementation()!
    rpc.mockImplementation(async method => {
      if (method === 'thread/resume' || method === 'turn/start') expect(await queued()).toEqual(messages)
      return ordinary(method)
    })
    await processor!.processThreadQueue(threadId)
    expect((await queued()).map((message: { id: string }) => message.id)).toEqual(['second'])
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
  })
  it('pauses after a raw native writer conflict and preserves queue order until explicit authorization', async () => {
    vi.useFakeTimers()
    const fixture = await setup({ thread: { status: { type: 'notLoaded' } } }, new Error('thread already has an active writer'))
    await processor!.processThreadQueue(threadId)
    expect(await queued()).toEqual(messages)
    const calls = fixture.rpc.mock.calls.length
    await vi.advanceTimersByTimeAsync(15000)
    await processor!.processThreadQueue(threadId)
    expect(fixture.rpc).toHaveBeenCalledTimes(calls)
    expect(fixture.rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)
    expect(fixture.control.status(threadId, fixture.client).activity).toBe('external')
    fixture.rpc.mockImplementation(async method => method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : method === 'turn/start' ? { turn: { id: 'accepted', status: 'inProgress' } } : {})
    processor!.authorize(threadId, fixture.client, fixture.proof)
    await processor!.processThreadQueue(threadId)
    expect(fixture.rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    expect((await queued()).map((message: { id: string }) => message.id)).toEqual(['second'])
  })
  it.each([
    { thread: { status: { type: 'unknown' } } },
    { thread: { status: {} } },
    {},
    { webReadOnlyReason: 'thread_writer_conflict', thread: { status: { type: 'idle' } } },
  ])('pauses without resuming or popping a queue for unconfirmed state %j', async read => {
    vi.useFakeTimers()
    const { rpc } = await setup(read)
    await processor!.processThreadQueue(threadId)
    const calls = rpc.mock.calls.length
    await vi.advanceTimersByTimeAsync(15000)
    await processor!.processThreadQueue(threadId)
    expect(rpc).toHaveBeenCalledTimes(calls)
    expect(rpc.mock.calls.every(([method]) => method === 'thread/read')).toBe(true)
    expect(await queued()).toEqual(messages)
  })
  it('keeps a known running task and its queue intact', async () => {
    const { rpc } = await setup({ thread: { status: { type: 'active' } } })
    await processor!.processThreadQueue(threadId)
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/read'])
    expect(await queued()).toEqual(messages)
  })
  it('keeps an ambiguous submission pending and never resends it after reauthorization', async () => {
    vi.useFakeTimers()
    const { rpc, client, proof } = await setup({ thread: { status: { type: 'idle' } } })
    const ordinary = rpc.getMockImplementation()!
    rpc.mockImplementation(async method => {
      if (method === 'turn/start') throw new Error('response lost after dispatch')
      return ordinary(method)
    })
    await processor!.processThreadQueue(threadId)
    await vi.advanceTimersByTimeAsync(15000)
    processor!.authorize(threadId, client, proof)
    await processor!.processThreadQueue(threadId)
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    expect(await queued()).toEqual(messages)
    const receipts = (await readFile(join(home, 'receipts.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(receipts).toHaveLength(1)
    expect(receipts[0].state).toBe('pending')
  })
  it('pauses only the affected queue and leaves another chat usable', async () => {
    const { rpc, control, client } = await setup({ thread: { status: { type: 'unknown' } } })
    await processor!.processThreadQueue(threadId)
    const other = 'other-chat'
    const file = join(home, '.codex-global-state.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    saved['thread-queue-state'][other] = [messages[0]]
    await writeFile(file, JSON.stringify(saved))
    const state = control.status(other, client)
    const owned = await control.claim(other, client, state.epoch, state.version, false)
    processor!.authorize(other, client, owned.proof!)
    rpc.mockImplementation(async method => method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : method === 'turn/start' ? { turn: { id: 'other-turn', status: 'inProgress' } } : {})
    await processor!.processThreadQueue(other)
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    expect(await queued()).toEqual(messages)
    expect(JSON.parse(await readFile(file, 'utf8'))['thread-queue-state'][other]).toBeUndefined()
  })
})
