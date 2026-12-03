export type ThreadSearchDocument = {
  id: string
  title: string
  preview: string
  messageText: string
  lowerTitle: string
  lowerPreview: string
  lowerMessageText: string
}

export type ThreadSearchIndex = {
  docsById: Map<string, ThreadSearchDocument>
}

export type ThreadSearchRpcClient = {
  rpc: (method: string, params: unknown) => Promise<unknown>
}

const THREAD_SEARCH_FULL_TEXT_THREAD_LIMIT = 100

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function extractThreadMessageText(threadReadPayload: unknown): string {
  const payload = asRecord(threadReadPayload)
  const thread = asRecord(payload?.thread)
  const turns = Array.isArray(thread?.turns) ? thread.turns : []
  const parts: string[] = []

  for (const turn of turns) {
    const turnRecord = asRecord(turn)
    const items = Array.isArray(turnRecord?.items) ? turnRecord.items : []
    for (const item of items) {
      const itemRecord = asRecord(item)
      const type = typeof itemRecord?.type === 'string' ? itemRecord.type : ''
      if (type === 'agentMessage' && typeof itemRecord?.text === 'string' && itemRecord.text.trim().length > 0) {
        parts.push(itemRecord.text.trim())
        continue
      }
      if (type === 'userMessage') {
        const content = Array.isArray(itemRecord?.content) ? itemRecord.content : []
        for (const block of content) {
          const blockRecord = asRecord(block)
          if (blockRecord?.type === 'text' && typeof blockRecord.text === 'string' && blockRecord.text.trim().length > 0) {
            parts.push(blockRecord.text.trim())
          }
        }
        continue
      }
      if (type === 'commandExecution') {
        const command = typeof itemRecord?.command === 'string' ? itemRecord.command.trim() : ''
        const output = typeof itemRecord?.aggregatedOutput === 'string' ? itemRecord.aggregatedOutput.trim() : ''
        if (command) parts.push(command)
        if (output) parts.push(output)
      }
    }
  }

  return parts.join('\n').trim()
}

function makeSearchDocument(id: string, title: string, preview: string, messageText: string): ThreadSearchDocument {
  return {
    id,
    title,
    preview,
    messageText,
    lowerTitle: title.toLowerCase(),
    lowerPreview: preview.toLowerCase(),
    lowerMessageText: messageText.toLowerCase(),
  }
}

export function isExactPhraseMatch(queryLower: string, doc: ThreadSearchDocument): boolean {
  if (!queryLower) return false
  return (
    doc.lowerTitle.includes(queryLower)
    || doc.lowerPreview.includes(queryLower)
    || doc.lowerMessageText.includes(queryLower)
  )
}

export function searchThreadIndex(index: ThreadSearchIndex, query: string, limit: number): string[] {
  const q = query.trim().toLowerCase()
  if (!q || limit <= 0) return []

  const matchedIds: string[] = []
  for (const [id, doc] of index.docsById.entries()) {
    if (isExactPhraseMatch(q, doc)) {
      matchedIds.push(id)
      if (matchedIds.length >= limit) break
    }
  }
  return matchedIds
}

async function loadAllThreadsForSearch(appServer: ThreadSearchRpcClient): Promise<ThreadSearchDocument[]> {
  const threads: Array<{ id: string; title: string; preview: string }> = []
  let cursor: string | null = null

  do {
    const response = asRecord(await appServer.rpc('thread/list', {
      archived: false,
      limit: 100,
      sortKey: 'updated_at',
      modelProviders: [],
      cursor,
    }))
    const data = Array.isArray(response?.data) ? response.data : []
    for (const row of data) {
      const record = asRecord(row)
      const id = typeof record?.id === 'string' ? record.id : ''
      if (!id) continue
      const title = typeof record?.name === 'string' && record.name.trim().length > 0
        ? record.name.trim()
        : (typeof record?.preview === 'string' && record.preview.trim().length > 0 ? record.preview.trim() : 'Untitled thread')
      const preview = typeof record?.preview === 'string' ? record.preview : ''
      threads.push({ id, title, preview })
    }
    cursor = typeof response?.nextCursor === 'string' && response.nextCursor.length > 0 ? response.nextCursor : null
  } while (cursor)

  const docsById = new Map<string, ThreadSearchDocument>()
  for (const thread of threads) {
    docsById.set(thread.id, makeSearchDocument(thread.id, thread.title, thread.preview, ''))
  }

  const fullTextThreads = threads.slice(0, THREAD_SEARCH_FULL_TEXT_THREAD_LIMIT)
  const concurrency = 4
  for (let offset = 0; offset < fullTextThreads.length; offset += concurrency) {
    const batch = fullTextThreads.slice(offset, offset + concurrency)
    const loaded = await Promise.all(batch.map(async (thread) => {
      try {
        const readResponse = await appServer.rpc('thread/read', {
          threadId: thread.id,
          includeTurns: true,
        })
        const messageText = extractThreadMessageText(readResponse)
        return makeSearchDocument(thread.id, thread.title, thread.preview, messageText)
      } catch {
        return null
      }
    }))
    for (const doc of loaded) {
      if (!doc) continue
      docsById.set(doc.id, doc)
    }
  }

  return Array.from(docsById.values())
}

export async function buildThreadSearchIndex(appServer: ThreadSearchRpcClient): Promise<ThreadSearchIndex> {
  const docs = await loadAllThreadsForSearch(appServer)
  const docsById = new Map<string, ThreadSearchDocument>()
  for (const doc of docs) {
    docsById.set(doc.id, doc)
  }
  return { docsById }
}
