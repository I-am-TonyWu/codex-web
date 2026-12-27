import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import type { WorkspaceBootstrap } from '../shared/workspaceRead.js'

type Snapshot = Omit<WorkspaceBootstrap, 'cursor' | 'cached'>

export function createWorkspaceIndex(path: string) {
  const workerEntry = new URL('./workspaceIndexWorker.js', import.meta.url)
  const available = existsSync(workerEntry)
  let worker: Worker | undefined
  let disabled = !available
  let request = 0
  const pending = new Map<number, (snapshot: Snapshot | null) => void>()

  function deactivate() {
    disabled = true
    for (const resolve of pending.values()) resolve(null)
    pending.clear()
    void worker?.terminate()
    worker = undefined
  }
  function connect() {
    if (disabled) return undefined
    if (worker) return worker
    try {
      worker = new Worker(workerEntry, { workerData: path })
      worker.on('error', deactivate)
      worker.on('exit', deactivate)
      worker.on('message', ({ id, snapshot }: { id: number; snapshot: Snapshot | null }) => {
        pending.get(id)?.(snapshot)
        pending.delete(id)
      })
      worker.unref()
      return worker
    } catch { deactivate(); return undefined }
  }
  return {
    available,
    read: () => {
      const thread = connect()
      if (!thread) return Promise.resolve(null)
      return new Promise<Snapshot | null>(resolve => {
        const id = ++request
        const timer = setTimeout(() => { pending.delete(id); resolve(null) }, 350)
        timer.unref()
        pending.set(id, snapshot => { clearTimeout(timer); resolve(snapshot) })
        thread.postMessage({ type: 'read', id })
      })
    },
    write: (snapshot: Snapshot) => connect()?.postMessage({ type: 'write', snapshot }),
    close: deactivate,
  }
}
