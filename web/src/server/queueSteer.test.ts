import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendQueueProcessor } from './codexAppServerBridge'
import { ConversationControl } from './conversationControl'

let home: string, processor: BackendQueueProcessor, control: ConversationControl
const T = 'queue-steer-test', items = ['A', 'B'].map(id => ({ id, text: id, imageUrls: [], skills: [], fileAttachments: [], collaborationMode: 'default' }))
const queueFile = () => join(home, '.codex-global-state.json')
async function save(queue = items) { await writeFile(queueFile(), JSON.stringify({ 'thread-queue-state': { [T]: queue } })) }
async function queue() { return JSON.parse(await readFile(queueFile(), 'utf8'))['thread-queue-state']?.[T] ?? [] }
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'queue-steer-')); vi.stubEnv('CODEX_HOME', home); await save() })
afterEach(async () => { processor?.dispose(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }) })
async function setup() {
  control = new ConversationControl(join(home, 'receipts.jsonl'))
  const client = control.register('scope', 'A'), state = control.status(T, client)
  const owned = await control.claim(T, client, state.epoch, state.version, false), proof = owned.proof!
  control.activity(T, 'running', 'R2')
  const rpc = vi.fn(async (method: string, _params: unknown): Promise<unknown> => method === 'turn/steer' ? { turnId: 'R2' } : { thread: { status: { type: 'idle' } } })
  processor = new BackendQueueProcessor({ rpc, onNotification: () => () => {} } as never, control)
  processor.authorize(T, client, proof)
  const promote = (id = 'A', requestId = 'queued-steer-request-001') => control.mutate(T, client, proof,
    () => processor.steerQueuedMessage(T, client, proof, requestId, id, 'R2'))
  return { client, proof, rpc, promote }
}
it('keeps rejected A/B and records the stale-round rejection without executor input', async () => {
  const { client, rpc, promote } = await setup(); control.activity(T, 'running', 'R3')
  await expect(promote()).rejects.toMatchObject({ code: 'control_turn_changed' })
  expect(rpc).not.toHaveBeenCalled(); expect(await queue()).toEqual(items)
  expect(await control.receipt('queued-steer-request-001', client)).toMatchObject({ state: 'rejected', queueMessageId: 'A', queueTurnId: 'R2' })
})
it('allows a new explicit attempt after a confirmed rejection, using the new round', async () => {
  const { client, proof, rpc, promote } = await setup(); control.activity(T, 'running', 'R3')
  await expect(promote()).rejects.toMatchObject({ code: 'control_turn_changed' })
  rpc.mockResolvedValue({ turnId: 'R3' })
  await expect(control.mutate(T, client, proof, () => processor.steerQueuedMessage(T, client, proof, 'queued-steer-request-002', 'A', 'R3'))).resolves.toEqual({ turnId: 'R3' })
  expect(rpc).toHaveBeenCalledTimes(1); expect((await queue()).map((row: { id: string }) => row.id)).toEqual(['B'])
})
it('rejects a stale owner without changing queued content', async () => {
  const { client, rpc, promote } = await setup(), other = control.register('scope', 'B'), state = control.status(T, other)
  await control.claim(T, other, state.epoch, state.version, true)
  await expect(promote()).rejects.toMatchObject({ code: 'control_conflict' })
  expect(rpc).not.toHaveBeenCalled(); expect(await queue()).toEqual(items)
  expect(control.status(T, client).owner?.id).toBe(other.id)
})
it('accepts once and removes only A while the original task is still running', async () => {
  const { rpc, promote } = await setup()
  const sending = promote(), drain = processor.processThreadQueue(T)
  await expect(sending).resolves.toEqual({ turnId: 'R2' }); await drain
  await expect(promote()).resolves.toEqual({ turnId: 'R2' })
  expect(rpc).toHaveBeenCalledTimes(1); expect(rpc.mock.calls[0]?.[0]).toBe('turn/steer')
  expect((await queue()).map((row: { id: string }) => row.id)).toEqual(['B'])
})
it('retains unknown A and B across restart and blocks repeated, edited or next-round delivery', async () => {
  const { client, proof, rpc, promote } = await setup()
  rpc.mockImplementation(async () => { control.activity(T, 'idle', 'R2'); throw new Error('executor response lost') })
  const sending = promote(), waitingDrain = processor.processThreadQueue(T)
  await expect(sending).rejects.toThrow('response lost'); await waitingDrain
  await expect(promote()).rejects.toMatchObject({ code: 'delivery_uncertain' })
  expect(await queue()).toEqual(items); expect(rpc).toHaveBeenCalledTimes(1)
  processor.dispose(); control = new ConversationControl(join(home, 'receipts.jsonl'))
  const reloaded = control.register('scope', 'reload')
  processor = new BackendQueueProcessor({ rpc, onNotification: () => () => {} } as never, control)
  await processor.refreshStatus(T, reloaded)
  expect(control.status(T, reloaded).queue).toMatchObject({ paused: true, pendingMessageId: 'A', count: 2 })
  await expect(processor.assertQueueEditable(T, reloaded)).rejects.toMatchObject({ code: 'delivery_uncertain' })
  await processor.processThreadQueue(T); expect(rpc).toHaveBeenCalledTimes(1)
  expect((await control.pendingQueueReceipts(T, reloaded)).map(row => row.id)).toEqual(['queued-steer-request-001'])
  expect(client.scope).toBe(reloaded.scope); expect(proof).toBeTruthy()
})
it('lets an already authorized queue run B after R completes without sending A again', async () => {
  const { rpc, promote } = await setup()
  rpc.mockImplementation(async method => {
    if (method === 'turn/steer') { control.activity(T, 'idle', 'R2'); return { turnId: 'R2' } }
    if (method === 'turn/start') { control.activity(T, 'running', 'R3'); return { turn: { id: 'R3', status: 'inProgress' } } }
    if (method === 'config/read') return { config: { model: 'fixture' } }
    return { thread: { status: { type: 'idle' } } }
  })
  const sending = promote(), drain = processor.processThreadQueue(T)
  await sending; await drain
  const next = rpc.mock.calls.filter(([method]) => method === 'turn/start')
  expect(next).toHaveLength(1)
  expect(next[0]?.[1]).toMatchObject({ input: [{ type: 'text', text: 'B' }] })
  expect(rpc.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1)
  expect(await queue()).toEqual([])
})
it('removes selected B by ID and preserves the latest order and other edited content', async () => {
  const { rpc, promote } = await setup()
  const latest = [{ ...items[0]!, id: 'C', text: 'new C' }, items[1]!, { ...items[0]!, text: 'edited A' }]
  rpc.mockImplementation(async () => { await save(latest); return { turnId: 'R2' } })
  await promote('B'); expect(await queue()).toEqual([latest[0], latest[2]])
})
it('does not let another login replay the same queued item with an unresolved receipt', async () => {
  const { rpc, promote } = await setup(); rpc.mockRejectedValue(new Error('unknown'))
  await expect(promote()).rejects.toThrow('unknown')
  const other = control.register('other scope', 'other'), state = control.status(T, other)
  const owned = await control.claim(T, other, state.epoch, state.version, true)
  await expect(control.mutate(T, other, owned.proof, () => processor.steerQueuedMessage(T, other, owned.proof!, 'another-request-0001', 'A', 'R2'))).rejects.toMatchObject({ code: 'delivery_uncertain' })
  expect(rpc).toHaveBeenCalledTimes(1); expect(await queue()).toEqual(items)
})
it('reconciles an accepted receipt after restart without replaying a stale queue item', async () => {
  const { rpc, promote } = await setup(); await promote(); await save()
  processor.dispose(); control = new ConversationControl(join(home, 'receipts.jsonl'))
  const current = control.register('scope', 'reload')
  processor = new BackendQueueProcessor({ rpc, onNotification: () => () => {} } as never, control)
  await processor.refreshStatus(T, current)
  expect((await queue()).map((row: { id: string }) => row.id)).toEqual(['B'])
  expect(control.status(T, current).queue).toMatchObject({ count: 1 })
  await processor.processThreadQueue(T); expect(rpc).toHaveBeenCalledTimes(1)
})
