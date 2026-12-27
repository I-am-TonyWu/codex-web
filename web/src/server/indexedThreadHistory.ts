import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Rollout = { path: string; size: number; mtimeMs: number }
type IndexedTurn = {
  id: string
  status: string
  error: unknown
  items: unknown[]
  startedAt: number | null
  completedAt: number | null
  durationMs: number | null
}
export type IndexedThreadPage = {
  rollout: Rollout
  startTurnIndex: number
  turns: IndexedTurn[]
  byteRange?: { start: number; end: number }
}

type Row = Record<string, unknown>
const turnStatuses = new Set(['completed', 'failed', 'interrupted', 'inProgress'])

function sameFile(file: Rollout): boolean {
  const current = statSync(file.path)
  return current.isFile() && current.size === file.size && current.mtimeMs === file.mtimeMs
}

export function matchesIndexedRollout(file: Rollout, path: unknown): boolean {
  if (typeof path !== 'string' || !path) return false
  try {
    const actual = resolve(path)
    const expected = resolve(file.path)
    return (process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected)
      && sameFile(file)
  } catch {
    return false
  }
}

export function readHistoryProjection<T>(
  home: string,
  threadId: string,
  read: (history: DatabaseSync, file: Rollout) => T,
): T | null {
  if (!/^[\w-]{1,160}$/.test(threadId)) return null
  let state: DatabaseSync | undefined
  let history: DatabaseSync | undefined
  try {
    state = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
    const path = state.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId)?.rollout_path
    if (typeof path !== 'string' || !path) return null
    const file = statSync(path)
    if (!file.isFile()) return null
    const rollout = { path, size: file.size, mtimeMs: file.mtimeMs }
    history = new DatabaseSync(join(home, 'thread_history_1.sqlite'), { readOnly: true })
    history.exec('BEGIN')
    const projection = history.prepare(
      'SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id = ?',
    ).get(threadId)
    if (projection?.next_rollout_byte_offset !== file.size) return null
    const result = read(history, rollout)
    return sameFile(rollout) ? result : null
  } catch {
    // A missing, rebuilding or incompatible index leaves the App Server as the reader.
    return null
  } finally {
    history?.close()
    state?.close()
  }
}

export function readIndexedThreadPage(home: string, threadId: string, beforeTurnId: string, limit: number): IndexedThreadPage | null {
  return readHistoryProjection(home, threadId, (db, rollout) => {
    const before = beforeTurnId
      ? db.prepare('SELECT rollout_ordinal FROM thread_turns WHERE thread_id = ? AND turn_id = ?')
        .get(threadId, beforeTurnId)?.rollout_ordinal
      : null
    if (beforeTurnId && typeof before !== 'number') return null

    const turns = db.prepare(`
      SELECT turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms,
             rollout_byte_offset, rollout_end_byte_offset
      FROM thread_turns
      WHERE thread_id = ? ${before === null ? '' : 'AND rollout_ordinal < ?'}
      ORDER BY rollout_ordinal DESC LIMIT ?
    `).all(...(typeof before === 'number' ? [threadId, before, limit] : [threadId, limit])).reverse()
    if (!turns.length) return null
    const first = turns[0]!
    const last = turns.at(-1)!
    if (typeof first.rollout_ordinal !== 'number') return null
    const beforePage = db.prepare(
      'SELECT COUNT(*) AS count FROM thread_turns WHERE thread_id = ? AND rollout_ordinal < ?',
    ).get(threadId, first.rollout_ordinal)?.count
    if (typeof beforePage !== 'number') return null

    const turnItems = db.prepare(`
      SELECT * FROM thread_items
      WHERE thread_id = ? AND turn_id = ? AND item_type <> 'mcpToolCall'
      ORDER BY rollout_ordinal, item_id
    `)
    const selected: IndexedTurn[] = []
    for (const row of turns) {
      if (typeof row.turn_id !== 'string' || typeof row.status !== 'string' || !turnStatuses.has(row.status)) return null
      const items = turnItems.all(threadId, row.turn_id).map(item => {
        const payload = JSON.parse(String(item.item_json)) as Row
        if (payload.id !== item.item_id || payload.type !== item.item_type) {
          throw new Error('Unexpected indexed item')
        }
        return {
          ...payload,
          startedAtMs: payload.startedAtMs ?? item.started_at_ms ?? item.created_at_ms,
          completedAtMs: payload.completedAtMs ?? item.completed_at_ms,
        }
      })
      selected.push({
        id: row.turn_id,
        status: row.status,
        error: typeof row.error_json === 'string' ? JSON.parse(row.error_json) : null,
        items,
        startedAt: typeof row.started_at === 'number' ? row.started_at : null,
        completedAt: typeof row.completed_at === 'number' ? row.completed_at : null,
        durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : null,
      })
    }
    const start = first.rollout_byte_offset
    const end = last.rollout_end_byte_offset ?? rollout.size
    const byteRange = typeof start === 'number' && typeof end === 'number' && start >= 0 && end >= start && end <= rollout.size
      ? { start, end }
      : undefined
    return { rollout, startTurnIndex: beforePage, turns: selected, byteRange }
  })
}

export function readIndexedCommand(home: string, threadId: string, turnId: string, itemId: string): unknown {
  return readHistoryProjection(home, threadId, db => {
    const item = db.prepare(`
      SELECT item_json FROM thread_items
      WHERE thread_id = ? AND turn_id = ? AND item_id = ? AND item_type = 'commandExecution'
    `).get(threadId, turnId, itemId)
    return typeof item?.item_json === 'string' ? JSON.parse(item.item_json) : null
  })
}
