import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { WorkspaceBootstrap } from '../shared/workspaceRead.js'

type Snapshot = Omit<WorkspaceBootstrap, 'cursor' | 'cached'>
type Command = { type: 'read'; id: number } | { type: 'write'; snapshot: Snapshot }

if (!parentPort || typeof workerData !== 'string') throw new Error('Missing workspace index worker context')
const port = parentPort
const database = new DatabaseSync(workerData)
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 500;
  CREATE TABLE IF NOT EXISTS recent_thread (
    id TEXT PRIMARY KEY, position INTEGER NOT NULL, summary TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS recent_thread_position ON recent_thread(position);
  CREATE TABLE IF NOT EXISTS workspace_snapshot (
    id INTEGER PRIMARY KEY, updated_at INTEGER NOT NULL, projects TEXT NOT NULL, next_cursor TEXT
  );
`)
const getSnapshot = database.prepare('SELECT updated_at, projects, next_cursor FROM workspace_snapshot WHERE id=1')
const getThreads = database.prepare('SELECT summary FROM recent_thread ORDER BY position, id')
const setThread = database.prepare('INSERT INTO recent_thread VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET position=excluded.position, summary=excluded.summary WHERE position<>excluded.position OR summary<>excluded.summary')
const setSnapshot = database.prepare('INSERT OR REPLACE INTO workspace_snapshot VALUES(1, ?, ?, ?)')

function write(snapshot: Snapshot) {
  database.exec('BEGIN IMMEDIATE')
  try {
    const existing = new Set(database.prepare('SELECT id FROM recent_thread').all().map(row => String(row.id)))
    for (const [position, thread] of snapshot.threads.entries()) {
      setThread.run(thread.id, position, JSON.stringify(thread))
      existing.delete(thread.id)
    }
    const remove = database.prepare('DELETE FROM recent_thread WHERE id=?')
    for (const id of existing) remove.run(id)
    setSnapshot.run(Date.now(), JSON.stringify(snapshot.projects), snapshot.nextCursor)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

port.on('message', (command: Command) => {
  if (command.type === 'write') { write(command.snapshot); return }
  const snapshot = getSnapshot.get()
  if (!snapshot || Date.now() - Number(snapshot.updated_at) > 120_000) {
    port.postMessage({ id: command.id, snapshot: null })
    return
  }
  port.postMessage({ id: command.id, snapshot: {
    projects: JSON.parse(String(snapshot.projects)),
    threads: getThreads.all().map(row => JSON.parse(String(row.summary))),
    nextCursor: snapshot.next_cursor,
  } })
})
