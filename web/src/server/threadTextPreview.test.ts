import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { readThreadTextPreview } from './threadTextPreview'

test('previews only indexed chat text and falls back when the projection is behind', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-web-thread-preview-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const rollout = join(home, 'rollout.jsonl')
  writeFileSync(rollout, 'test rollout\n')
  const state = new DatabaseSync(join(home, 'state_5.sqlite'))
  try {
    state.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT)')
    state.prepare('INSERT INTO threads VALUES (?, ?)').run('chat', rollout)
  } finally {
    state.close()
  }
  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  try {
    history.exec(`
      CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);
      CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_type TEXT, item_json TEXT, rollout_ordinal INTEGER);
    `)
    history.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('chat', Buffer.byteLength('test rollout\n'))
    const insert = history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)')
    insert.run('chat', 'question', 'userMessage', JSON.stringify({ content: [{ type: 'text', text: 'Question' }] }), 1)
    insert.run('chat', 'progress', 'agentMessage', JSON.stringify({ text: 'Progress', phase: 'commentary' }), 2)
    insert.run('another-chat', 'unrelated', 'agentMessage', JSON.stringify({ text: 'Unrelated' }), 3)
    insert.run('chat', 'answer', 'agentMessage', JSON.stringify({ text: 'Answer', phase: 'final_answer' }), 4)
  } finally {
    history.close()
  }

  expect(readThreadTextPreview(home, 'chat')).toEqual([
    { id: 'question', role: 'user', text: 'Question' },
    { id: 'answer', role: 'assistant', text: 'Answer' },
  ])
  appendFileSync(rollout, 'projection has yet to catch up')
  expect(readThreadTextPreview(home, 'chat')).toEqual([])
})
