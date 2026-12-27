type ReadKey = 'threads' | 'roots' | 'titles' | 'history' | 'historyCache' | 'sidebar'
type InitialReads = Partial<Record<ReadKey, Promise<Response | null>>> & {
  startedAt: number
  historyThreadId?: string
}

declare global {
  interface Window { codexInitialReads?: InitialReads }
}

export function takeInitialRead<T>(key: ReadKey, threadId?: string): Promise<T | undefined> | undefined {
  if (typeof window === 'undefined') return
  const reads = window.codexInitialReads
  if (!reads || performance.now() - reads.startedAt > 10_000) return
  if (key === 'history' && reads.historyThreadId !== threadId) return
  const request = reads[key]
  delete reads[key]
  // The normal application request also handles expired sessions and errors.
  return request?.then(response => response?.ok ? response.json() as Promise<T> : undefined).catch(() => undefined)
}
