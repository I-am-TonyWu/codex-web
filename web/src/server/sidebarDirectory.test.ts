import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applySidebarReply, type SidebarData } from '../shared/sidebarDirectory.js'
import { createSidebarDirectory } from './sidebarDirectory.js'

function data(...ids: string[]): SidebarData {
  return {
    threads: ids.map(id => ({ id, name: `Chat ${id}` })),
    roots: { order: ['/work'] },
    titles: { titles: {}, order: [] },
    nextCursor: null,
  }
}

describe('sidebar directory', () => {
  it('reads the saved authorized first page before rebuilding, and does not reuse it for a different account', async () => {
    const home = await mkdtemp(join(tmpdir(), 'sidebar-directory-'))
    const first = createSidebarDirectory(home, async () => data('first'))
    const full = await first.read(null, false)
    expect(full).toMatchObject({ kind: 'full', refresh: false, data: data('first') })
    await vi.waitFor(async () => {
      const raw = await readFile(join(home, 'webui-sidebar-v2.json'), 'utf8')
      expect(JSON.parse(raw).revision).toBe(full?.revision)
    })

    const rebuild = vi.fn(async () => data('other'))
    const restarted = createSidebarDirectory(home, rebuild)
    expect(await restarted.read(full!.revision, false)).toEqual({
      revision: full!.revision, kind: 'unchanged', refresh: true,
    })
    expect(rebuild).not.toHaveBeenCalled()
    await writeFile(join(home, 'auth.json'), '{}')
    expect(await restarted.read(full!.revision, false)).toMatchObject({
      kind: 'full', refresh: false, data: data('other'),
    })
    expect(rebuild).toHaveBeenCalledTimes(1)
  })

  it('shares concurrent refreshes and sends only changed fields for a known revision', async () => {
    const home = await mkdtemp(join(tmpdir(), 'sidebar-delta-'))
    const before = data('one', 'two', 'removed')
    const after = { ...data('two', 'new', 'one'), roots: { order: ['/updated'] }, nextCursor: 'next' }
    const load = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after)
    const directory = createSidebarDirectory(home, load)
    const results = await Promise.all([directory.read(null, false), directory.read(null, false)])
    const original = results[0]!
    expect(results[1]).toEqual(original)
    expect(load).toHaveBeenCalledTimes(1)

    directory.invalidate()
    const reply = (await directory.read(original.revision, true))!
    expect(reply).toMatchObject({
      kind: 'delta', base: original.revision, patch: {
        order: ['two', 'new', 'one'], upsert: [{ id: 'new', name: 'Chat new' }],
        remove: ['removed'], roots: after.roots, nextCursor: 'next',
      },
    })
    expect(reply.kind === 'delta' && 'titles' in reply.patch).toBe(false)
    expect(applySidebarReply({ revision: original.revision, data: before }, reply)?.data).toEqual(after)
    expect(applySidebarReply(undefined, reply)).toBeUndefined()
  })
})
