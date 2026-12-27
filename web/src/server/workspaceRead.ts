import { randomUUID } from 'node:crypto'
import type { RequestHandler, Response } from 'express'
import type { WorkspaceBootstrap, WorkspaceEvent, WorkspaceHistory, WorkspaceMessage, WorkspaceProject, WorkspaceThread, WorkspaceTurn } from '../shared/workspaceRead.js'
import type { IncomingMessage } from 'node:http'
import { ExpiringSnapshot } from './expiringSnapshot.js'
import type { createWorkspaceIndex } from './workspaceIndex.js'

type Row = Record<string, unknown>
type Notification = { method: string; params: unknown }
type WorkspaceSource = {
  threads: (cursor: string | null) => Promise<unknown>
  thread: (id: string, includeTurns: boolean) => Promise<unknown>
  turns: (id: string, cursor: string | null, limit: number) => Promise<unknown>
  projects: () => Promise<{ projects: WorkspaceProject[]; membership?: Record<string, string>; projectless?: string[] }>
  subscribe: (listener: (notification: Notification) => void) => () => void
}

const PAGE_SIZE = 20
const EVENT_LIMIT = 512
const HISTORY_CACHE_LIMIT = 32
const row = (value: unknown): Row => value && typeof value === 'object' ? value as Row : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const string = (value: unknown): string => typeof value === 'string' ? value : ''

function toThread(value: unknown): WorkspaceThread {
  const source = row(value)
  return {
    id: string(source.id),
    title: (string(source.name) || string(source.preview) || '未命名会话').slice(0, 160),
    projectId: string(source.projectId) || null,
    cwd: string(source.cwd),
    status: string(row(source.status).type) || 'notLoaded',
  }
}

function toTurns(data: unknown[]): WorkspaceTurn[] {
  return data.map(value => {
    const turn = row(value)
    return {
      id: string(turn.id),
      messages: list(turn.items).flatMap<WorkspaceMessage>(value => {
        const item = row(value)
        const id = string(item.id)
        if (!id) return []
        if (item.type === 'agentMessage') return [{ id, role: 'assistant' as const, text: string(item.text).slice(0, 64_000) }]
        if (item.type !== 'userMessage') return []
        return [{ id, role: 'user' as const, text: list(item.content).map(part => {
          const content = row(part)
          return content.type === 'text' ? string(content.text) : content.type === 'image' || content.type === 'localImage' ? '[图片]' : ''
        }).filter(Boolean).join('\n').slice(0, 64_000) }]
      }),
    }
  })
}

function olderPage(payload: unknown, cursor: string | null) {
  const turns = list(row(row(payload).thread).turns)
  const index = cursor ? turns.findIndex(turn => row(turn).id === cursor) : turns.length
  if (index < 0) throw new Error('历史分页位置已变化，请重新打开会话。')
  const start = Math.max(0, index - PAGE_SIZE)
  return { turns: toTurns(turns.slice(start, index)), nextCursor: start ? 'legacy:' + string(row(turns[start]).id) : null }
}

function toEvent(notification: Notification): WorkspaceEvent[] {
  const params = row(notification.params)
  const threadId = string(params.threadId) || string(row(params.thread).id)
  switch (notification.method) {
    case 'thread/started':
    case 'thread/archived':
    case 'thread/unarchived':
    case 'thread/name/updated':
    case 'thread/metadata/updated':
    case 'project/updated':
      return [{ type: 'sidebar' }]
    case 'turn/started':
    case 'turn/completed':
    case 'thread/status/changed':
    case 'web/thread/desktopUpdated':
      return [
        { type: 'sidebar' },
        ...(threadId ? [{ type: 'history' as const, threadId,
          status: notification.method === 'turn/started' ? 'active' : string(row(params.status).type) || undefined }] : []),
      ]
    case 'item/agentMessage/delta': {
      const turnId = string(params.turnId)
      const itemId = string(params.itemId)
      const delta = string(params.delta)
      return threadId && turnId && itemId && delta && delta.length <= 16_384
        ? [{ type: 'text', threadId, turnId, itemId, delta }]
        : []
    }
    case 'item/completed':
      return threadId && ['userMessage', 'agentMessage'].includes(string(row(params.item).type))
        ? [{ type: 'history', threadId }]
        : []
    default: return []
  }
}

export function createWorkspaceRead(source: WorkspaceSource, index?: ReturnType<typeof createWorkspaceIndex>) {
  let epoch = randomUUID()
  let sequence = 0
  const cursor = () => epoch + '.' + sequence
  type Entry = { sequence: number; event: WorkspaceEvent }
  const events: Entry[] = []
  const streams = new Set<{ res: Response; threadId: string }>()
  const history = new Map<string, ExpiringSnapshot<Omit<WorkspaceHistory, 'cursor'>>>()
  let unsubscribe: (() => void) | undefined
  let releaseTimer: NodeJS.Timeout | undefined
  let supportsTurns: boolean | undefined
  let hydrated = false
  let allowed = (_req: IncomingMessage) => true
  const projects = new ExpiringSnapshot(source.projects, 4_000)
  type ThreadPage = { threads: WorkspaceThread[]; nextCursor: string | null }
  function withProjects(threads: ThreadPage, snapshot: Awaited<ReturnType<WorkspaceSource['projects']>>) {
    const projectless = new Set(snapshot.projectless)
    return {
      ...threads,
      projects: snapshot.projects,
      threads: threads.threads.map(thread => projectless.has(thread.id)
        ? { ...thread, projectId: null, projectless: true as const }
        : { ...thread, projectId: snapshot.membership?.[thread.id] ?? thread.projectId }),
    }
  }
  async function threadPage(after: string | null) {
    const payload = row(await source.threads(after))
    return { threads: list(payload.data).map(toThread).filter(thread => thread.id),
      nextCursor: string(payload.nextCursor) || null }
  }
  const recent = new ExpiringSnapshot(() => threadPage(null), 2_000)
  const bootSnapshot = new ExpiringSnapshot(async () => {
    const [threadData, projectData] = await Promise.all([recent.get(), projects.get()])
    const snapshot = withProjects(threadData, projectData)
    hydrated = true
    index?.write(snapshot)
    return snapshot
  }, 2_000)

  function emit(event: WorkspaceEvent) {
    if (event.type === 'sidebar') { recent.invalidate(); bootSnapshot.invalidate() }
    if (event.type === 'history') history.get(event.threadId)?.invalidate()
    const entry = { sequence: ++sequence, event }
    events.push(entry)
    if (events.length > EVENT_LIMIT) events.shift()
    for (const stream of streams) send(stream, entry)
  }

  function releaseLater() {
    clearTimeout(releaseTimer)
    if (streams.size) return
    releaseTimer = setTimeout(() => {
      unsubscribe?.()
      unsubscribe = undefined
      epoch = randomUUID()
      sequence = 0
      events.length = 0
      recent.invalidate()
      bootSnapshot.invalidate()
      history.clear()
    }, 20_000)
    releaseTimer.unref()
  }

  function observe() {
    unsubscribe ??= source.subscribe(event => toEvent(event).forEach(emit))
    releaseLater()
  }

  function send(stream: { res: Response; threadId: string }, entry: Entry) {
    if ('threadId' in entry.event && entry.event.threadId !== stream.threadId) return
    if (!allowed(stream.res.req)) { stream.res.end(); return }
    if (stream.res.writableLength > 256 * 1024) { stream.res.destroy(); return }
    stream.res.write('id: ' + epoch + '.' + entry.sequence + '\ndata: ' + JSON.stringify(entry.event) + '\n\n')
  }

  async function loadHistory(id: string, after: string | null) {
    if (supportsTurns === false || after?.startsWith('legacy:')) {
      const payload = await source.thread(id, true)
      return { thread: toThread(row(payload).thread), ...olderPage(payload, after?.slice(7) ?? null) }
    }
    const results = await Promise.allSettled([source.thread(id, false), source.turns(id, after, PAGE_SIZE)])
    const [thread, page] = results
    if (thread.status === 'rejected') throw thread.reason
    if (page.status === 'rejected') {
      if (after || !/unknown method|method not found|unsupported|not supported|unrecognized method/i.test(String(page.reason))) throw page.reason
      if (/unknown method|method not found|unrecognized method/i.test(String(page.reason))) supportsTurns = false
      const payload = await source.thread(id, true)
      return { thread: toThread(row(payload).thread), ...olderPage(payload, null) }
    }
    supportsTurns = true
    return { thread: toThread(row(thread.value).thread), turns: toTurns(list(row(page.value).data).slice().reverse()),
      nextCursor: string(row(page.value).nextCursor) || null }
  }

  function latestHistory(id: string) {
    const existing = history.get(id)
    if (existing) return existing.get()
    if (history.size >= HISTORY_CACHE_LIMIT) history.delete(history.keys().next().value!)
    const snapshot = new ExpiringSnapshot(() => loadHistory(id, null), 2_000)
    history.set(id, snapshot)
    return snapshot.get()
  }

  async function primeHistory(id: string, position: string) {
    let timer: NodeJS.Timeout | undefined
    try {
      const history = await Promise.race([
        latestHistory(id).catch(() => null),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 30); timer.unref() }),
      ])
      if (history?.thread.id === id && Buffer.byteLength(JSON.stringify(history)) <= 20 * 1024) {
        return { ...history, cursor: position }
      }
    } finally { clearTimeout(timer) }
  }

  const route: RequestHandler = async (req, res, next) => {
    if (!req.path.startsWith('/api/v2/')) { next(); return }
    const started = performance.now()
    res.setHeader('Cache-Control', 'private, no-store')
    function reply(status: number, payload: unknown) {
      res.setHeader('Server-Timing', 'workspace;dur=' + (performance.now() - started).toFixed(1))
      res.status(status).json(payload)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { reply(405, { error: '仅支持只读请求。' }); return }
    const after = typeof req.query.cursor === 'string' && req.query.cursor.length <= 2048 ? req.query.cursor : null
    try {
      if (req.path === '/api/v2/bootstrap') {
        observe()
        const position = cursor()
        const live = after
          ? Promise.all([threadPage(after), projects.get()]).then(([data, projectData]) => withProjects(data, projectData))
          : bootSnapshot.get()
        const result: WorkspaceBootstrap = !after && !hydrated && index?.available && req.query.fresh !== '1'
          ? await Promise.race([
            live.then(snapshot => ({ ...snapshot, cursor: position })),
            index.read().then(snapshot => snapshot ? ({ ...snapshot, cursor: position, cached: true as const })
              : live.then(value => ({ ...value, cursor: position }))),
          ])
          : { ...await live, cursor: position }
        if (!after && req.query.prime === '1' && result.threads[0]) {
          result.recentHistory = await primeHistory(result.threads[0].id, position)
        }
        reply(200, result)
        return
      }
      const match = /^\/api\/v2\/threads\/([\w-]{1,160})\/history$/.exec(req.path)
      if (match) {
        observe()
        const id = match[1]!
        const position = cursor()
        const data = await (after ? loadHistory(id, after) : latestHistory(id))
        if (data.thread.id !== id) { reply(404, { error: '会话不存在。' }); return }
        reply(200, { ...data, cursor: position } satisfies WorkspaceHistory)
        return
      }
      if (req.path !== '/api/v2/events' || req.method === 'HEAD') { reply(404, { error: '此接口不存在。' }); return }
      if (streams.size >= 24) { reply(503, { error: '实时连接已达上限。' }); return }
      const threadId = typeof req.query.threadId === 'string' && /^[\w-]{1,160}$/.test(req.query.threadId) ? req.query.threadId : ''
      const since = req.get('Last-Event-ID') || after
      const [lastEpoch, lastSequence] = (since ?? '').split('.')
      const sinceSequence = Number(lastSequence)
      const stream = { res, threadId }
      res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' }).flushHeaders()
      res.write('retry: 700\n: connected\n\n')
      if (since && lastEpoch === epoch && Number.isSafeInteger(sinceSequence) && sinceSequence <= sequence &&
          sinceSequence >= (events[0]?.sequence ?? sequence + 1) - 1) {
        for (const entry of events) if (entry.sequence > sinceSequence) send(stream, entry)
      } else if (since) {
        send(stream, { sequence, event: { type: 'reset' } })
      }
      streams.add(stream)
      observe()
      const heartbeat = setInterval(() => {
        if (!allowed(req)) { res.end(); return }
        res.write(': heartbeat\n\n')
      }, 15_000)
      heartbeat.unref()
      res.once('close', () => {
        clearInterval(heartbeat)
        streams.delete(stream)
        releaseLater()
      })
    } catch (error) {
      if (res.headersSent) { res.end(); return }
      console.warn('[workspace]', error instanceof Error ? error.name : 'read failed')
      reply(502, { error: '无法读取 Codex 数据，请重试。' })
    }
  }
  return {
    route,
    setAuthorizer: (authorize: (req: IncomingMessage) => boolean) => { allowed = authorize },
    close: () => {
      clearTimeout(releaseTimer)
      unsubscribe?.()
      unsubscribe = undefined
      for (const { res } of streams) res.end()
      index?.close()
    },
  }
}
