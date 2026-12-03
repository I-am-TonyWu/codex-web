import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseJsonState, readStateSnapshot, updateJsonState } from './jsonState.js'

const projectKeys = [
  'local-projects',
  'thread-project-assignments',
  'thread-project-membership-host-ids',
  'projectless-thread-ids',
  'sidebar-project-thread-orders',
  'electron-saved-workspace-roots',
  'electron-workspace-root-labels',
  'active-workspace-roots',
  'project-order',
  'remote-projects',
]

type ProjectState = Record<string, unknown>

function withProjectDatabase<T>(
  codexHome: string,
  readOnly: boolean,
  run: (db: DatabaseSync) => T,
): T | undefined {
  const path = join(codexHome, '.codex-global-state.sqlite')
  if (!existsSync(path)) return undefined
  const db = new DatabaseSync(path, { readOnly, timeout: 100 })
  try {
    return run(db)
  } finally {
    db.close()
  }
}

function readProjectSettings(db: DatabaseSync): ProjectState | undefined {
  const rows = db.prepare(`
    SELECT key, value FROM settings
    WHERE scope = 'global' AND key IN (${projectKeys.map(() => '?').join(', ')})
  `).all(...projectKeys) as { key: string; value: string }[]
  const settings = Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]))
  const projects = settings['local-projects']
  return projects && typeof projects === 'object' && !Array.isArray(projects) ? settings : undefined
}

const legacyStatePath = (codexHome: string): string => join(codexHome, '.codex-global-state.json')

export async function readDesktopProjectState(codexHome: string): Promise<ProjectState> {
  // Once migrated, SQLite owns project metadata. The old JSON can retain stale assignments.
  return withProjectDatabase(codexHome, true, readProjectSettings)
    ?? parseJsonState(await readStateSnapshot(legacyStatePath(codexHome)))
}

export function updateSqliteProjectState(
  codexHome: string,
  update: (state: ProjectState) => ProjectState,
): boolean {
  return withProjectDatabase(codexHome, false, db => {
    db.exec('BEGIN IMMEDIATE')
    const previous = readProjectSettings(db)
    if (!previous) return false
    const next = update({ ...previous })
    const save = db.prepare(`
      INSERT INTO settings (scope, key, value) VALUES ('global', ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value
    `)
    for (const key of projectKeys) {
      const value = JSON.stringify(next[key])
      if (value !== undefined && value !== JSON.stringify(previous[key])) save.run(key, value)
    }
    db.exec('COMMIT')
    return true
  }) ?? false
}

export async function updateDesktopProjectState(
  codexHome: string,
  update: (state: ProjectState) => ProjectState,
): Promise<void> {
  if (!updateSqliteProjectState(codexHome, update)) {
    await updateJsonState(legacyStatePath(codexHome), state => {
      Object.assign(state, update(state))
    })
  }
}
