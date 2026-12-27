import { join } from 'node:path'
import { open, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { serializeFileUpdate, updateJsonState } from './jsonState.js'
import type { ProjectClient } from './nativeProjects.js'

const registryPath = (home: string) => join(home, 'webui-forked-threads.json')

export async function rememberForkedThread(home: string, id: string): Promise<void> {
  await updateJsonState(registryPath(home), state => {
    delete state[id]; state[id] = true
    for (const key of Object.keys(state).slice(0, -256)) delete state[key]
  })
}

export async function forgetForkedThread(home: string, id: string): Promise<void> {
  await updateJsonState(registryPath(home), state => { delete state[id]; return state })
}

export function nameForkedThread(
  home: string,
  client: ProjectClient,
  sourceId: string,
  forkId: string,
  fallbackTitle: string,
  readTitles: () => Promise<Record<string, string>>,
): Promise<string> {
  return serializeFileUpdate(registryPath(home), async () => {
    const titles = await readTitles()
    let sourceTitle = titles[sourceId]?.trim() || fallbackTitle
    const siblingTitles = Object.entries(titles).filter(([id]) => id !== forkId).map(([, title]) => title)
    let database: DatabaseSync | undefined
    try {
      database = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
      const indexedTitle = database.prepare('SELECT title FROM threads WHERE id = ?').get(sourceId)?.title
      if (!titles[sourceId]?.trim() && typeof indexedTitle === 'string' && indexedTitle.trim()) {
        sourceTitle = indexedTitle.trim()
      }
      const prefix = sourceTitle + ' ('
      for (const { title } of database.prepare('SELECT title FROM threads WHERE id <> ? AND substr(title, 1, ?) = ?')
        .iterate(forkId, [...prefix].length, prefix)) {
        if (typeof title === 'string') siblingTitles.push(title)
      }
    } catch {
      // The title cache also covers installations without a compatible state index.
    } finally {
      database?.close()
    }

    const prefix = sourceTitle + ' ('
    let next = 2
    for (const title of siblingTitles) {
      if (!title.startsWith(prefix)) continue
      const number = title.slice(prefix.length).match(/^([1-9]\d*)\)$/u)?.[1]
      const candidate = Number(number) + 1
      if (Number.isSafeInteger(candidate)) next = Math.max(next, candidate)
    }
    const name = `${prefix}${next})`
    await client.rpc('thread/name/set', { threadId: forkId, name })
    return name
  })
}

type ForkCandidate = { id: string; rollout_path: string }
type ForkThread = { id: string; archived?: boolean; path?: string; parentThreadId?: string | null }

async function findDesktopForks(home: string, listed: Set<string>): Promise<string[]> {
  let database: DatabaseSync | undefined
  let candidates: ForkCandidate[]
  try {
    database = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
    candidates = database.prepare(`
      SELECT id, rollout_path FROM threads
      WHERE archived = 0
        AND source IN ('vscode', 'appServer', '{"custom":"atlas"}', '{"custom":"chatgpt"}')
        AND attached_thread_parent_id IS NULL
      ORDER BY updated_at_ms DESC LIMIT 64
    `).all() as ForkCandidate[]
  } catch {
    return []
  } finally {
    database?.close()
  }

  const forks = await Promise.all(candidates.filter(row => !listed.has(row.id)).map(async row => {
    try {
      const file = await open(row.rollout_path, 'r')
      try {
        const buffer = Buffer.alloc(32 * 1024)
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
        const newline = buffer.subarray(0, bytesRead).indexOf(10)
        if (newline < 0) return
        const meta = JSON.parse(buffer.toString('utf8', 0, newline))
        if (meta.type === 'session_meta' && meta.payload?.id === row.id
          && typeof meta.payload.forked_from_id === 'string' && meta.payload.forked_from_id
          && !meta.payload.parent_thread_id) return row.id
      } finally {
        await file.close()
      }
    } catch {
      // The desktop can archive or rotate the rollout while its index is being read.
    }
  }))
  return forks.filter((id): id is string => !!id)
}

// Some CLI versions can read a new fork by ID while omitting it from thread/list.
export async function includeForkedThreads(home: string, client: ProjectClient, payload: unknown): Promise<unknown> {
  const page = payload as { data?: { id: string }[] }
  if (!Array.isArray(page?.data)) return payload
  const listed = new Set(page.data.map(thread => thread.id))
  const [webForks, desktopForks] = await Promise.all([
    readFile(registryPath(home), 'utf8').then(contents => Object.keys(JSON.parse(contents))).catch(() => []),
    findDesktopForks(home, listed),
  ])
  const ids = [...new Set([...webForks, ...desktopForks])].filter(id => !listed.has(id))
  if (!ids.length) return payload
  const extra = await Promise.all(ids.map(async threadId => {
    try {
      const { thread } = await client.rpc('thread/read', { threadId, includeTurns: false }) as { thread?: ForkThread }
      return thread?.id === threadId && !thread.archived && !thread.parentThreadId
        && !/(?:^|[/\\])archived_sessions[/\\]/u.test(thread.path ?? '') ? thread : undefined
    } catch {
      return undefined
    }
  }))
  return { ...page, data: [...extra.filter(thread => thread !== undefined), ...page.data] }
}
