import type { WorkspaceBootstrap, WorkspaceHistory } from '../shared/workspaceRead'
import express from 'express'
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWorkspaceRead } from './workspaceRead'
import { requestPolicy } from './requestPolicy'

let server: Server
let base: string
let notify: (value: { method: string; params: unknown }) => void
const thread = { id: 'fixture', name: '性能会话', projectId: 'one', status: { type: 'idle' } }
const turns = Array.from({ length: 42 }, (_, index) => ({
  id: 'turn-' + index,
  items: [{ id: 'item-' + index, type: 'agentMessage', text: '回答 ' + index },
    { id: 'tool-' + index, type: 'commandExecution', aggregatedOutput: 'hidden command' }],
}))
const source = {
  threads: vi.fn(async (_cursor: string | null) => ({ data: [thread], nextCursor: null })),
  projects: vi.fn(async () => ({ projects: [{ id: 'one', name: '测试项目', cwd: '/workspace' }] })),
  thread: vi.fn(async (_id: string, include: boolean) => ({ thread: { ...thread, turns: include ? turns : [] } })),
  turns: vi.fn(async (_id: string, cursor: string | null, limit: number) => {
    const end = cursor ? Number(cursor) : turns.length
    const start = Math.max(0, end - limit)
    return { data: turns.slice(start, end).reverse(), nextCursor: start ? String(start) : null }
  }),
  subscribe: vi.fn((listener: typeof notify) => { notify = listener; return disposeSub }),
}
const disposeSub = vi.fn()
let workspace: ReturnType<typeof createWorkspaceRead>
beforeEach(async () => {
  vi.clearAllMocks()
  workspace = createWorkspaceRead(source)
  const app = express()
  app.use(requestPolicy, workspace.route)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
})

afterEach(async () => {
  workspace.close()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

it('coalesces simultaneous bootstrap and projects, and serves private read-only data', async () => {
  const requests = await Promise.all(Array.from({ length: 5 }, () => fetch(base + '/api/v2/bootstrap')))
  expect(source.threads).toHaveBeenCalledTimes(1)
  expect(source.projects).toHaveBeenCalledTimes(1)
  expect(requests[0]?.headers.get('cache-control')).toBe('private, no-store')
  expect((await requests[1].json() as WorkspaceBootstrap).threads[0].id).toBe(thread.id)
  expect((await fetch(base + '/api/v2/bootstrap', { headers: { origin: 'https://foreign.example' } })).status).toBe(403)
})

it('keeps page boundaries and avoids full history and tool output on supported clients', async () => {
  const path = base + '/api/v2/threads/fixture/history'
  const first = await (await fetch(path)).json() as WorkspaceHistory
  const second = await (await fetch(path + '?cursor=' + first.nextCursor)).json() as WorkspaceHistory
  expect(first.turns.map((turn: { id: string }) => turn.id)).toEqual(turns.slice(22).map(turn => turn.id))
  expect(second.turns.map((turn: { id: string }) => turn.id)).toEqual(turns.slice(2, 22).map(turn => turn.id))
  expect(JSON.stringify(first)).not.toContain('hidden command')
  expect(source.thread).toHaveBeenNthCalledWith(1, 'fixture', false)
  expect(source.thread.mock.calls.every(([, include]) => !include)).toBe(true)
})

it('uses the bounded bootstrap history to populate the same first page cache', async () => {
  const data = await (await fetch(base + '/api/v2/bootstrap?prime=1')).json() as WorkspaceBootstrap
  expect(data.recentHistory?.thread.id).toBe('fixture')
  const page = await (await fetch(base + '/api/v2/threads/fixture/history')).json() as WorkspaceHistory
  expect(data.recentHistory?.turns).toEqual(page.turns)
  expect(source.turns).toHaveBeenCalledTimes(1)
})

it('pages legacy history on a missing read-only App Server method', async () => {
  source.turns.mockRejectedValueOnce(new Error('method not found'))
  const path = base + '/api/v2/threads/fixture/history'
  const first = await (await fetch(path)).json() as WorkspaceHistory
  const second = await (await fetch(path + '?cursor=' + first.nextCursor)).json() as WorkspaceHistory
  expect(second.turns[0].id).toBe('turn-2')
  expect(source.turns).toHaveBeenCalledTimes(1)
  expect(source.thread.mock.calls).toEqual([['fixture', false], ['fixture', true], ['fixture', true]])
})

it('replays filtered stream events by cursor and stops expired subscriptions', async () => {
  const first = await fetch(base + '/api/v2/events?threadId=fixture')
  const reader = first.body!.getReader()
  const decoder = new TextDecoder()
  await reader.read()
  notify({ method: 'item/agentMessage/delta', params: { threadId: 'other', turnId: 'a', itemId: 'b', delta: 'private' } })
  notify({ method: 'item/agentMessage/delta', params: { threadId: 'fixture', turnId: 'a', itemId: 'b', delta: 'first' } })
  const text = decoder.decode((await reader.read()).value)
  expect(text).toContain('first')
  expect(text).not.toContain('private')
  const cursor = text.match(/^id: (.+)$/m)![1]!
  notify({ method: 'item/agentMessage/delta', params: { threadId: 'fixture', turnId: 'a', itemId: 'b', delta: 'replayed' } })
  await reader.cancel()
  const again = await fetch(base + '/api/v2/events?threadId=fixture', { headers: { 'Last-Event-ID': cursor } })
  const next = again.body!.getReader()
  let replay = decoder.decode((await next.read()).value)
  if (!replay.includes('replayed')) replay += decoder.decode((await next.read()).value)
  expect(replay).toContain('replayed')
  workspace.setAuthorizer(() => false)
  notify({ method: 'item/agentMessage/delta', params: { threadId: 'fixture', turnId: 'a', itemId: 'b', delta: 'expired' } })
  expect((await next.read()).done).toBe(true)
  workspace.close()
  await vi.waitFor(() => expect(disposeSub).toHaveBeenCalled())
})
