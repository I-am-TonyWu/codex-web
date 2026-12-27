const { createInterface } = require('node:readline')

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.180.0')
  process.exit(0)
}
if (/^\d+$/.test(process.argv[2] || '') && process.env.CODEX_WEB_DESKTOP_FIXTURE_LOG) {
  console.log('ready')
  createInterface({ input: process.stdin }).on('line', line => {
    require('node:fs').appendFileSync(process.env.CODEX_WEB_DESKTOP_FIXTURE_LOG, line + '\n')
  })
  return
}

const now = Math.floor(Date.now() / 1000)
const threads = Array.from({ length: 10_000 }, (_, index) => {
  const title = 'Benchmark task ' + (index + 1).toString().padStart(5, '0')
  return { id: 'fixture-' + (index + 1), name: title, preview: title, cwd: process.cwd(), modelProvider: 'openai',
    createdAt: now - index, updatedAt: now - index, status: { type: 'idle' }, source: 'cli', turns: [] }
})
const fixture = threads[0]
fixture.turns = Array.from({ length: 2_000 }, (_, index) => ({
  id: 'turn-' + index, status: 'completed', error: null, items: [
    { id: 'user-' + index, type: 'userMessage', content: [{ type: 'text', text: 'Fixture request ' + index, text_elements: [] }] },
    { id: 'answer-' + index, type: 'agentMessage', text: index === 1999 ? 'Latest benchmark response 1999'
      : 'Fixture answer ' + index + ' ' + 'A representative response with ordinary conversation text. '.repeat(5) },
  ],
}))
const write = message => process.stdout.write(JSON.stringify(message) + '\n')

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line)
  if (id === undefined) return
  const thread = threads.find(item => item.id === params?.threadId)
  let result = {}
  switch (method) {
    case 'initialize':
      result = { userAgent: 'codex-workspace-benchmark' }
      break
    case 'thread/list': {
      const start = Number(params.cursor || 0)
      const end = Math.min(start + (params.limit || 25), threads.length)
      result = { data: threads.slice(start, end).map(item => ({ ...item, turns: [] })), nextCursor: end < threads.length ? String(end) : null }
      break
    }
    case 'thread/read':
    case 'thread/resume':
      if (!thread) { write({ id, error: { code: -32602, message: 'thread not found' } }); return }
      result = { thread: { ...thread, turns: params.includeTurns || method === 'thread/resume' ? thread.turns : [] } }
      break
    case 'thread/turns/list': {
      if (!thread) { write({ id, error: { code: -32602, message: 'thread not found' } }); return }
      const end = params.cursor ? Number(params.cursor) : thread.turns.length
      const start = Math.max(0, end - params.limit)
      result = { data: thread.turns.slice(start, end).reverse(), nextCursor: start ? String(start) : null }
      break
    }
    case 'thread/start': {
      const item = { ...fixture, id: 'new-fixture-' + threads.length, name: 'New fixture task', preview: 'New fixture task', turns: [] }
      threads.unshift(item)
      write({ method: 'thread/started', params: { thread: item } })
      result = { thread: item }
      break
    }
    case 'turn/start': {
      const turn = { id: 'local-turn-' + thread.turns.length, status: 'inProgress', error: null, items: [] }
      const threadId = thread.id
      thread.status = { type: 'active' }
      thread.turns.push(turn)
      write({ method: 'turn/started', params: { threadId, turn } })
      const item = { id: turn.id + '-reply', type: 'agentMessage', text: 'Fixture stream delivered.' }
      setTimeout(() => write({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: item.id, delta: item.text } }), 150)
      setTimeout(() => {
        turn.items.push(...[{ id: turn.id + '-request', type: 'userMessage', content: params.input }, item])
        turn.status = 'completed'
        thread.status = { type: 'idle' }
        write({ method: 'turn/completed', params: { threadId, turn } })
      }, 350)
      result = { turn }
      break
    }
    case 'thread/loaded/list':
    case 'project/list':
    case 'skills/list':
      result = { data: [], nextCursor: null }
      break
    case 'model/list':
      result = { data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture', isDefault: true }], nextCursor: null }
      break
  }
  write({ id, result })
})
