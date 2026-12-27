import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { matchesIndexedRollout, readIndexedCommand, readIndexedThreadPage } from './indexedThreadHistory'

test('reads exact, chronological windows from a current index and rejects stale history', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-indexed-history-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const rollout = join(home, 'rollout.jsonl')
  const content = 'first\nsecond\nthird\nfourth\n'
  writeFileSync(rollout, content)
  const state = new DatabaseSync(join(home, 'state_5.sqlite'))
  state.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT)')
  state.prepare('INSERT INTO threads VALUES (?, ?)').run('thread-a', rollout)
  state.close()

  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  history.exec(`
    CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
      error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
      rollout_byte_offset INTEGER, rollout_end_byte_offset INTEGER);
    CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT,
      item_json TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, started_at_ms INTEGER, completed_at_ms INTEGER);
  `)
  history.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('thread-a', Buffer.byteLength(content))
  const putTurn = history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const putItem = history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const largeOutput = 'complete command output '.repeat(200)
  for (const [index, turnId, start, end] of [
    [0, 'first', 0, 6], [1, 'second', 6, 13], [2, 'third', 13, 19], [3, 'fourth', 19, 26],
  ] as const) {
    putTurn.run('thread-a', turnId, index * 4, 'completed', null, null, null, null, start, end)
    const item = { id: turnId + '-cmd', type: 'commandExecution', command: 'help', aggregatedOutput: largeOutput }
    putItem.run('thread-a', turnId, item.id, item.type, JSON.stringify(item), index * 4 + 1, 5_000, null, 6_000)
    putItem.run('thread-a', turnId, 'ignored', 'mcpToolCall', '{"type":"mcpToolCall"}', index * 4 + 2, null, null, null)
  }
  history.close()

  const newest = readIndexedThreadPage(home, 'thread-a', '', 2)
  expect(newest?.startTurnIndex).toBe(2)
  expect(newest?.turns.map(turn => turn.id)).toEqual(['third', 'fourth'])
  expect(newest?.turns[0]?.items).toHaveLength(1)
  expect(newest?.turns[0]?.items[0]).toMatchObject({ startedAtMs: 5_000, completedAtMs: 6_000 })
  expect(newest?.byteRange).toEqual({ start: 13, end: 26 })
  expect(readIndexedThreadPage(home, 'thread-a', 'third', 2)?.turns.map(turn => turn.id)).toEqual(['first', 'second'])
  expect(readIndexedThreadPage(home, 'thread-a', 'removed', 2)).toBeNull()
  expect(readIndexedCommand(home, 'thread-a', 'third', 'third-cmd')).toMatchObject({ aggregatedOutput: largeOutput })
  expect(readIndexedCommand(home, 'thread-a', 'second', 'third-cmd')).toBeNull()
  expect(matchesIndexedRollout(newest!.rollout, rollout)).toBe(true)

  appendFileSync(rollout, 'new event\n')
  expect(matchesIndexedRollout(newest!.rollout, rollout)).toBe(false)
  expect(readIndexedThreadPage(home, 'thread-a', '', 2)).toBeNull()
})
