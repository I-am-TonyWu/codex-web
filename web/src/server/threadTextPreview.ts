import { readHistoryProjection } from './indexedThreadHistory.js'

type PreviewMessage = { id: string; role: 'user' | 'assistant'; text: string }

export function readThreadTextPreview(home: string, threadId: string): PreviewMessage[] {
  return readHistoryProjection(home, threadId, history => {
    const rows = history.prepare(`
      SELECT item_id, item_type, item_json
      FROM thread_items
      WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage')
        AND length(item_json) <= 160000
      ORDER BY rollout_ordinal DESC LIMIT 12
    `).all(threadId)
    const messages: PreviewMessage[] = []
    for (const row of rows) {
      if (typeof row.item_id !== 'string' || typeof row.item_json !== 'string') continue
      const item = JSON.parse(row.item_json) as { text?: string; content?: Array<{ type?: string; text?: string }>; phase?: string }
      const user = row.item_type === 'userMessage'
      if (!user && item.phase && item.phase !== 'final_answer') continue
      const text = user && Array.isArray(item.content)
        ? item.content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
        : item.text
      if (typeof text !== 'string' || !text.trim()) continue
      messages.push({ id: row.item_id, role: user ? 'user' : 'assistant', text: text.slice(0, 8000) })
      if (messages.length === 4) break
    }
    return messages.reverse()
  }) ?? []
}
