import { expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { rememberForkedThread, forgetForkedThread, includeForkedThreads, nameForkedThread } from './forkedThreads'

it('keeps a readable fork visible across reloads without duplicating native results or reviving archived threads', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-forks-'))
  try {
    const calls: string[] = []
    const client = { rpc: async (_: string, params: unknown) => {
      const { threadId } = params as { threadId: string }; calls.push(threadId)
      return { thread: { id: threadId, name: 'Fork', turns: [] } }
    } }
    await rememberForkedThread(home, 'fork')
    expect(await includeForkedThreads(home, client, { data: [{ id: 'original' }], nextCursor: null })).toMatchObject({ data: [{ id: 'fork' }, { id: 'original' }] })
    expect(await includeForkedThreads(home, client, { data: [{ id: 'fork' }] })).toEqual({ data: [{ id: 'fork' }] })
    expect(calls).toEqual(['fork'])
    await forgetForkedThread(home, 'fork')
    expect(await includeForkedThreads(home, client, { data: [] })).toEqual({ data: [] })
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('starts fork names at (2) and reserves successive numbers for concurrent requests', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-fork-titles-'))
  try {
    const titles: Record<string, string> = { source: 'Project', 'new-fork': 'Project (2)' }
    const client = { rpc: async (method: string, params: unknown) => {
      expect(method).toBe('thread/name/set')
      const { threadId, name } = params as { threadId: string; name: string }
      titles[threadId] = name
    } }
    const name = (id: string) => nameForkedThread(home, client, 'source', id, 'Fallback', async () => ({ ...titles }))
    expect(await Promise.all([name('new-fork'), name('another-fork')])).toEqual(['Project (2)', 'Project (3)'])
    expect(titles.source).toBe('Project')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('uses the source title and continues desktop fork numbering from the state index', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-indexed-fork-titles-'))
  try {
    const database = new DatabaseSync(join(home, 'state_5.sqlite'))
    try {
      database.exec("CREATE TABLE threads (id TEXT, title TEXT); INSERT INTO threads VALUES ('source', '📁 Project'), ('indexed', '📁 Project (14)'), ('other', '📁 Project details (51)')")
    } finally {
      database.close()
    }
    const client = { rpc: async () => ({}) }
    expect(await nameForkedThread(home, client, 'source', 'fork', 'Fallback', async () => ({
      desktop: '📁 Project (12)', notes: '📁 Project (999) notes',
    }))).toBe('📁 Project (15)')
    expect(await nameForkedThread(home, client, 'source', 'fork', 'Fallback', async () => ({
      desktop: '📁 Project (16)',
    }))).toBe('📁 Project (17)')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('recovers desktop forks absent from the native list and filters out attached, archived, and unreadable sessions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-desktop-forks-'))
  try {
    const database = new DatabaseSync(join(home, 'state_5.sqlite'))
    try {
      database.exec('CREATE TABLE threads (id, rollout_path, archived, source, attached_thread_parent_id, updated_at_ms)')
      const insert = database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)')
      for (const id of ['desktop-fork', 'already-listed', 'archived', 'attached', 'subagent', 'unreadable', 'unforked']) {
        const path = join(home, id + '.jsonl')
        await writeFile(path, JSON.stringify({
          type: 'session_meta', payload: { id, ...(id !== 'unforked' ? { forked_from_id: 'original' } : {}) },
        }) + '\n')
        insert.run(id, path, id === 'archived' ? 1 : 0, id === 'subagent' ? '{"subagent":"other"}' : 'vscode', id === 'attached' ? 'original' : null, 20)
      }
    } finally {
      database.close()
    }
    const requested: string[] = []
    const client = { rpc: async (_: string, params: unknown) => {
      const { threadId, includeTurns } = params as { threadId: string; includeTurns: boolean }
      expect(includeTurns).toBe(false)
      requested.push(threadId)
      if (threadId === 'unreadable') throw new Error('Thread not available')
      return { thread: { id: threadId, name: 'Desktop fork' } }
    } }
    expect(await includeForkedThreads(home, client, { data: [{ id: 'already-listed' }], nextCursor: 'cursor' })).toEqual({
      data: [{ id: 'desktop-fork', name: 'Desktop fork' }, { id: 'already-listed' }], nextCursor: 'cursor',
    })
    expect(requested.sort()).toEqual(['desktop-fork', 'unreadable'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
