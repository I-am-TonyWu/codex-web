import { watch, type FSWatcher } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

interface RolloutStatEntry {
  path: string
  size: number
  mtimeMs: number
  ino?: number
}

interface TrackedRolloutFile {
  path: string
  threadId: string
  offset: number
  pendingBytes: Buffer
  size: number
  mtimeMs: number
  ino?: number
  emittedThreadStarted: boolean
  currentTurnId: string
  activeAgentItemId: string
  ordinalCounter: number
  emittedStartedIds: Set<string>
  emittedCompletedIds: Set<string>
  streamedAgentText: Map<string, string>
  streamedReasoningText: Map<string, string>
  suppressedTurnIds: Set<string>
}

interface TrackedIndexFile {
  offset: number
  pendingBytes: Buffer
  size: number
  mtimeMs: number
}

export interface SessionSyncWatcherOptions {
  getCodexHomeDir: () => string
  onNotification: (notification: { method: string; params: Record<string, unknown> }) => void
  onThreadChanged?: (threadId: string) => void
  shouldSuppressThread?: (threadId: string) => boolean
  pollIntervalMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 700
const FULL_RECONCILE_INTERVAL_MS = 10_000
const HOT_FILE_WINDOW_MS = 5 * 60_000
const MAX_HOT_FILES = 32
const STAT_CONCURRENCY = 64
const EMPTY_BUFFER = Buffer.alloc(0)
const LOCAL_EVENT_TTL_MS = 10 * 60_000
const MAX_LOCAL_EVENT_IDS = 4000
const THREAD_UUID_FROM_FILENAME_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readStr(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readTrimmedStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry
      const rec = asRecord(entry)
      return rec ? readStr(rec.text ?? rec.summary) : ''
    })
    .filter((text) => text.length > 0)
}

function extractThreadIdFromFilename(filePath: string): string {
  const match = basename(filePath).match(THREAD_UUID_FROM_FILENAME_RE)
  return match?.[1] ?? ''
}

function extractTextFromContentParts(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const rawPart of content) {
    if (typeof rawPart === 'string') {
      if (rawPart) parts.push(rawPart)
      continue
    }
    const part = asRecord(rawPart)
    if (!part) continue
    const text = readStr(part.text)
    if (text) parts.push(text)
  }
  return parts.join('')
}

function normalizeUserMessageContent(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const normalized: Array<Record<string, unknown>> = []
  for (const rawPart of content) {
    const part = asRecord(rawPart)
    if (!part) continue
    const type = readTrimmedStr(part.type)
    const lowerType = type.toLowerCase()
    if ((lowerType === 'text' || lowerType === 'input_text') && typeof part.text === 'string') {
      normalized.push({ type: 'text', text: part.text })
    } else if (lowerType === 'image' || lowerType === 'localimage' || lowerType === 'local_image') {
      normalized.push({
        type: lowerType === 'image' ? 'image' : 'localImage',
        ...(typeof part.url === 'string' ? { url: part.url } : {}),
        ...(typeof part.path === 'string' ? { path: part.path } : {}),
      })
    } else {
      normalized.push(part)
    }
  }
  return normalized
}

function stringifyCommand(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((part) => (typeof part === 'string' ? part : '')).filter(Boolean).join(' ')
}

function parseIsoTimestampSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined
}

async function readAppendedLines(
  filePath: string,
  offset: number,
  size: number,
  pendingBytes: Buffer,
): Promise<{ lines: string[]; nextOffset: number; nextPendingBytes: Buffer }> {
  if (size <= offset) {
    return { lines: [], nextOffset: offset, nextPendingBytes: pendingBytes }
  }
  const bytesToRead = size - offset
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead)
    let totalRead = 0
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, offset + totalRead)
      if (bytesRead <= 0) break
      totalRead += bytesRead
    }
    const chunk = buffer.subarray(0, totalRead)
    const combined = pendingBytes.length > 0 ? Buffer.concat([pendingBytes, chunk]) : chunk
    const lastNewline = combined.lastIndexOf(0x0a)
    if (lastNewline < 0) {
      return {
        lines: [],
        nextOffset: offset + totalRead,
        nextPendingBytes: Buffer.from(combined),
      }
    }
    const completeText = combined.subarray(0, lastNewline + 1).toString('utf8')
    const nextPendingBytes = lastNewline + 1 < combined.length
      ? Buffer.from(combined.subarray(lastNewline + 1))
      : EMPTY_BUFFER
    const split = completeText.split(/\r?\n/u)
    return {
      lines: split.filter((line) => line.trim().length > 0),
      nextOffset: offset + totalRead,
      nextPendingBytes,
    }
  } finally {
    await handle.close()
  }
}

async function collectRolloutPaths(rootDir: string, pathsOut: string[]): Promise<void> {
  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  const subdirPromises: Promise<void>[] = []
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      subdirPromises.push(collectRolloutPaths(fullPath, pathsOut))
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      pathsOut.push(fullPath)
    }
  }
  if (subdirPromises.length > 0) {
    await Promise.all(subdirPromises)
  }
}

async function statPathsConcurrently(paths: string[]): Promise<RolloutStatEntry[]> {
  if (paths.length === 0) return []
  const out: RolloutStatEntry[] = []
  let cursor = 0
  const workerCount = Math.min(STAT_CONCURRENCY, paths.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < paths.length) {
      const idx = cursor++
      const fullPath = paths[idx]!
      try {
        const st = await stat(fullPath)
        out.push({ path: fullPath, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino })
      } catch {
        // Ignore transient or deleted files mid-scan.
      }
    }
  })
  await Promise.all(workers)
  return out
}

async function collectRolloutFiles(rootDir: string): Promise<RolloutStatEntry[]> {
  const paths: string[] = []
  await collectRolloutPaths(rootDir, paths)
  return statPathsConcurrently(paths)
}

function resetTrackedFile(tracked: TrackedRolloutFile): void {
  tracked.offset = 0
  tracked.pendingBytes = EMPTY_BUFFER
  tracked.currentTurnId = ''
  tracked.activeAgentItemId = ''
  tracked.emittedStartedIds.clear()
  tracked.emittedCompletedIds.clear()
  tracked.streamedAgentText.clear()
  tracked.streamedReasoningText.clear()
  tracked.suppressedTurnIds.clear()
}

export class SessionSyncWatcher {
  private readonly files = new Map<string, TrackedRolloutFile>()
  private readonly threadPathById = new Map<string, string>()
  private readonly hotPaths = new Set<string>()
  private readonly dirtyPaths = new Set<string>()
  private dirtyIndex = false
  private forceNextFullScan = false
  private indexFile: TrackedIndexFile = { offset: 0, pendingBytes: EMPTY_BUFFER, size: 0, mtimeMs: 0 }
  private baselineReady = false
  private lastFullScanAt = 0
  private subscriberCount = 0
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollPromise: Promise<void> | null = null
  private disposed = false
  private readonly localIds = new Map<string, number>()
  private watchers: FSWatcher[] = []
  private watchedHome = ''
  private watchHealthy = false

  constructor(private readonly options: SessionSyncWatcherOptions) {}

  acquireSubscriber(): () => void {
    if (this.disposed) return () => {}
    this.subscriberCount += 1
    this.start()
    let released = false
    return () => {
      if (released) return
      released = true
      this.subscriberCount = Math.max(0, this.subscriberCount - 1)
      if (this.subscriberCount === 0) {
        this.stop()
      }
    }
  }

  private closeFsWatchers(): void {
    for (const watcher of this.watchers) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.watchers = []
    this.watchedHome = ''
    this.watchHealthy = false
  }

  private ensureFsWatchers(codexHome: string): void {
    if (this.disposed || !this.pollTimer || !codexHome) return
    if (this.watchHealthy && this.watchedHome === codexHome) return
    this.closeFsWatchers()
    const sessionsDir = join(codexHome, 'sessions')
    try {
      const homeWatcher = watch(codexHome, (_eventType, filename) => {
        if (typeof filename === 'string') {
          if (filename === 'session_index.jsonl') {
            this.dirtyIndex = true
          } else if (filename === 'sessions') {
            this.forceNextFullScan = true
          }
        } else {
          this.dirtyIndex = true
        }
      })
      homeWatcher.unref?.()
      homeWatcher.on('error', () => {
        this.watchHealthy = false
      })
      this.watchers.push(homeWatcher)

      const sessionsWatcher = watch(sessionsDir, { recursive: true }, (_eventType, filename) => {
        if (typeof filename === 'string') {
          if (filename.endsWith('.jsonl')) {
            this.dirtyPaths.add(resolve(sessionsDir, filename))
          } else {
            this.forceNextFullScan = true
          }
        } else {
          this.forceNextFullScan = true
        }
      })
      sessionsWatcher.unref?.()
      sessionsWatcher.on('error', () => {
        this.watchHealthy = false
      })
      this.watchers.push(sessionsWatcher)
      this.watchedHome = codexHome
      this.watchHealthy = true
    } catch {
      this.closeFsWatchers()
    }
  }

  start(): void {
    if (this.disposed || this.pollTimer) return
    const intervalMs = Math.max(250, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    void this.pollOnce().catch(() => undefined)
    this.pollTimer = setInterval(() => {
      const hotOnly =
        this.baselineReady
        && this.watchHealthy
        && !this.forceNextFullScan
        && (Date.now() - this.lastFullScanAt) < FULL_RECONCILE_INTERVAL_MS
      void this.pollOnce({ hotOnly }).catch(() => undefined)
    }, intervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.closeFsWatchers()
  }

  reset(): void {
    this.stop()
    this.files.clear()
    this.threadPathById.clear()
    this.hotPaths.clear()
    this.dirtyPaths.clear()
    this.dirtyIndex = false
    this.forceNextFullScan = false
    this.indexFile = { offset: 0, pendingBytes: EMPTY_BUFFER, size: 0, mtimeMs: 0 }
    this.baselineReady = false
    this.lastFullScanAt = 0
    this.localIds.clear()
  }

  dispose(): void {
    this.disposed = true
    this.subscriberCount = 0
    this.reset()
  }

  markLocalEvent(kind: 'turn' | 'item', id: string): void {
    const trimmed = id.trim()
    if (!trimmed) return
    const now = Date.now()
    this.localIds.set(`${kind}:${trimmed}`, now)
    if (this.localIds.size > MAX_LOCAL_EVENT_IDS) {
      const cutoff = now - LOCAL_EVENT_TTL_MS
      for (const [key, timestamp] of this.localIds) {
        if (timestamp < cutoff || this.localIds.size > MAX_LOCAL_EVENT_IDS) {
          this.localIds.delete(key)
        }
        if (this.localIds.size <= Math.floor(MAX_LOCAL_EVENT_IDS * 0.8)) break
      }
    }
  }

  private hasLocalId(kind: 'turn' | 'item', id: string): boolean {
    const key = `${kind}:${id.trim()}`
    const recordedAt = this.localIds.get(key)
    if (recordedAt === undefined) return false
    if (Date.now() - recordedAt > LOCAL_EVENT_TTL_MS) {
      this.localIds.delete(key)
      return false
    }
    return true
  }

  async pollOnce(options?: { hotOnly?: boolean }): Promise<void> {
    if (this.disposed) return
    if (this.pollPromise) {
      await this.pollPromise
      return
    }
    this.pollPromise = this.runPoll(Boolean(options?.hotOnly)).finally(() => {
      this.pollPromise = null
    })
    await this.pollPromise
  }

  private promoteHotPath(filePath: string): void {
    if (this.hotPaths.has(filePath)) {
      this.hotPaths.delete(filePath)
    }
    this.hotPaths.add(filePath)
    if (this.hotPaths.size <= MAX_HOT_FILES) return
    for (const candidate of this.hotPaths) {
      if (this.hotPaths.size <= MAX_HOT_FILES) break
      const tracked = this.files.get(candidate)
      if (!tracked || !tracked.currentTurnId) {
        this.hotPaths.delete(candidate)
      }
    }
  }

  private async runPoll(hotOnly: boolean): Promise<void> {
    const codexHome = this.options.getCodexHomeDir()
    if (!codexHome) return

    const sessionsDir = join(codexHome, 'sessions')
    const indexPath = join(codexHome, 'session_index.jsonl')
    if (this.pollTimer) {
      this.ensureFsWatchers(codexHome)
    }

    if (!this.baselineReady || !hotOnly) {
      this.dirtyPaths.clear()
      const currentFiles = await collectRolloutFiles(sessionsDir)
      const now = Date.now()
      this.lastFullScanAt = now
      this.forceNextFullScan = false

      if (!this.baselineReady) {
        for (const file of currentFiles) {
          const threadId = extractThreadIdFromFilename(file.path)
          this.files.set(file.path, {
            path: file.path,
            threadId,
            offset: file.size,
            pendingBytes: EMPTY_BUFFER,
            size: file.size,
            mtimeMs: file.mtimeMs,
            ino: file.ino,
            emittedThreadStarted: true,
            currentTurnId: '',
            activeAgentItemId: '',
            ordinalCounter: 0,
            emittedStartedIds: new Set(),
            emittedCompletedIds: new Set(),
            streamedAgentText: new Map(),
            streamedReasoningText: new Map(),
            suppressedTurnIds: new Set(),
          })
          if (threadId) this.threadPathById.set(threadId, file.path)
        }
        const newest = [...currentFiles]
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, MAX_HOT_FILES)
        for (const file of newest) {
          if (now - file.mtimeMs <= HOT_FILE_WINDOW_MS || this.hotPaths.size < Math.min(8, MAX_HOT_FILES)) {
            this.promoteHotPath(file.path)
          }
        }
        try {
          const idxStat = await stat(indexPath)
          this.indexFile = { offset: idxStat.size, pendingBytes: EMPTY_BUFFER, size: idxStat.size, mtimeMs: idxStat.mtimeMs }
        } catch {
          this.indexFile = { offset: 0, pendingBytes: EMPTY_BUFFER, size: 0, mtimeMs: 0 }
        }
        this.baselineReady = true
        return
      }

      const activePaths = new Set(currentFiles.map((file) => file.path))
      for (const existingPath of this.files.keys()) {
        if (!activePaths.has(existingPath)) {
          const removed = this.files.get(existingPath)
          if (removed?.threadId && this.threadPathById.get(removed.threadId) === existingPath) {
            this.threadPathById.delete(removed.threadId)
          }
          this.files.delete(existingPath)
          this.hotPaths.delete(existingPath)
        }
      }

      await this.pollSessionIndex(indexPath)
      await this.processRolloutStatEntries(currentFiles)
      return
    }

    // Fast path during active fs.watch monitoring: stat only hot + dirty paths.
    const dirtyList = [...this.dirtyPaths]
    this.dirtyPaths.clear()
    const probeSet = new Set<string>(this.hotPaths)
    for (const p of dirtyList) probeSet.add(p)
    const probePaths = [...probeSet]
    const statEntries = probePaths.length > 0 ? await statPathsConcurrently(probePaths) : []
    const foundPaths = new Set(statEntries.map((entry) => entry.path))
    for (const candidate of probePaths) {
      if (!foundPaths.has(candidate)) {
        const removed = this.files.get(candidate)
        if (removed?.threadId && this.threadPathById.get(removed.threadId) === candidate) {
          this.threadPathById.delete(removed.threadId)
        }
        this.files.delete(candidate)
        this.hotPaths.delete(candidate)
      }
    }

    await this.pollSessionIndex(indexPath)
    await this.processRolloutStatEntries(statEntries)
  }

  private async processRolloutStatEntries(entries: RolloutStatEntry[]): Promise<void> {
    for (const file of entries) {
      let tracked = this.files.get(file.path)
      if (!tracked) {
        const threadId = extractThreadIdFromFilename(file.path)
        tracked = {
          path: file.path,
          threadId,
          offset: 0,
          pendingBytes: EMPTY_BUFFER,
          size: 0,
          mtimeMs: 0,
          ino: file.ino,
          emittedThreadStarted: false,
          currentTurnId: '',
          activeAgentItemId: '',
          ordinalCounter: 0,
          emittedStartedIds: new Set(),
          emittedCompletedIds: new Set(),
          streamedAgentText: new Map(),
          streamedReasoningText: new Map(),
          suppressedTurnIds: new Set(),
        }
        this.files.set(file.path, tracked)
        if (threadId) this.threadPathById.set(threadId, file.path)
      } else if (file.size === tracked.size && file.mtimeMs === tracked.mtimeMs && (!file.ino || file.ino === tracked.ino)) {
        continue
      } else if (file.size < tracked.offset || (tracked.ino && file.ino && file.ino !== tracked.ino)) {
        resetTrackedFile(tracked)
        tracked.ino = file.ino
      }

      this.promoteHotPath(file.path)

      const { lines, nextOffset, nextPendingBytes } = await readAppendedLines(
        file.path,
        tracked.offset,
        file.size,
        tracked.pendingBytes,
      )
      tracked.offset = nextOffset
      tracked.pendingBytes = nextPendingBytes
      tracked.size = file.size
      tracked.mtimeMs = file.mtimeMs
      if (file.ino) tracked.ino = file.ino

      if (lines.length > 0) {
        this.processRolloutLines(tracked, lines)
      }
    }
  }

  private async pollSessionIndex(indexPath: string): Promise<void> {
    let idxStat
    try {
      idxStat = await stat(indexPath)
    } catch {
      return
    }
    this.dirtyIndex = false
    if (idxStat.size === this.indexFile.size && idxStat.mtimeMs === this.indexFile.mtimeMs) {
      return
    }
    if (idxStat.size < this.indexFile.offset) {
      this.indexFile.offset = 0
      this.indexFile.pendingBytes = EMPTY_BUFFER
    }
    const { lines, nextOffset, nextPendingBytes } = await readAppendedLines(
      indexPath,
      this.indexFile.offset,
      idxStat.size,
      this.indexFile.pendingBytes,
    )
    this.indexFile = {
      offset: nextOffset,
      pendingBytes: nextPendingBytes,
      size: idxStat.size,
      mtimeMs: idxStat.mtimeMs,
    }
    const updatedThreadIds = new Set<string>()
    for (const line of lines) {
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = asRecord(JSON.parse(line))
      } catch {
        continue
      }
      if (!parsed) continue
      const threadId = readTrimmedStr(parsed.id)
      if (!threadId) continue
      const indexedPath = this.threadPathById.get(threadId)
      if (indexedPath) {
        this.promoteHotPath(indexedPath)
      }
      if (this.options.shouldSuppressThread?.(threadId)) continue
      this.options.onThreadChanged?.(threadId)
      const threadName = readTrimmedStr(parsed.thread_name)
      if (threadName) {
        this.options.onNotification({
          method: 'thread/name/updated',
          params: { threadId, name: threadName, executionSource: 'desktop' },
        })
      }
      updatedThreadIds.add(threadId)
    }
    for (const threadId of updatedThreadIds) {
      this.options.onNotification({
        method: 'thread/updated',
        params: { threadId, executionSource: 'desktop' },
      })
    }
  }

  private processRolloutLines(tracked: TrackedRolloutFile, lines: string[]): void {
    let emittedForThread = false
    let emittedThreadSummaryEvent = false
    let emittedThreadId = tracked.threadId

    const emit = (method: string, params: Record<string, unknown>) => {
      emittedForThread = true
      if (method !== 'item/agentMessage/delta' && method !== 'item/reasoning/textDelta') {
        emittedThreadSummaryEvent = true
      }
      this.options.onNotification({ method, params })
    }

    for (const line of lines) {
      let record: Record<string, unknown> | null = null
      try {
        record = asRecord(JSON.parse(line))
      } catch {
        continue
      }
      if (!record) continue

      const entryType = readTrimmedStr(record.type)
      const payload = asRecord(record.payload)
      if (!payload) continue

      if (!tracked.threadId) {
        const metaThreadId = readTrimmedStr(payload.id ?? payload.session_id ?? payload.thread_id)
        if (metaThreadId) {
          tracked.threadId = metaThreadId
          emittedThreadId = metaThreadId
        }
      }

      const threadId = tracked.threadId || readTrimmedStr(payload.thread_id)
      if (!threadId) continue
      emittedThreadId = threadId
      const suppressed = Boolean(this.options.shouldSuppressThread?.(threadId))

      if (entryType === 'session_meta') {
        if (!tracked.emittedThreadStarted && !suppressed) {
          tracked.emittedThreadStarted = true
          const createdAt = parseIsoTimestampSeconds(payload.timestamp ?? record.timestamp)
          emit('thread/started', {
            thread: {
              id: threadId,
              cwd: readStr(payload.cwd),
              path: tracked.path,
              ...(createdAt !== undefined ? { createdAt, updatedAt: createdAt } : {}),
            },
            executionSource: 'desktop',
          })
        }
        continue
      }

      if (!tracked.emittedThreadStarted && !suppressed) {
        tracked.emittedThreadStarted = true
        emit('thread/started', {
          thread: { id: threadId, path: tracked.path },
          executionSource: 'desktop',
        })
      }

      if (entryType === 'event_msg') {
        const payloadType = readTrimmedStr(payload.type)
        if (payloadType === 'task_started') {
          const attribution = asRecord(payload.turn_attribution)
          const turnId = readTrimmedStr(payload.turn_id ?? attribution?.turn_id) || `watcher-turn-${++tracked.ordinalCounter}`
          tracked.currentTurnId = turnId
          tracked.activeAgentItemId = ''
          if (suppressed || this.hasLocalId('turn', turnId)) {
            tracked.suppressedTurnIds.add(turnId)
            continue
          }
          emit('turn/started', {
            threadId,
            turn: { id: turnId, status: 'inProgress', items: [] },
            executionSource: 'desktop',
          })
          emit('thread/status/changed', {
            threadId,
            status: { type: 'active', activeFlags: [] },
            executionSource: 'desktop',
          })
          continue
        }

        if (payloadType === 'task_complete' || payloadType === 'turn_aborted') {
          const turnId = readTrimmedStr(payload.turn_id ?? payload.root_turn_id) || tracked.currentTurnId
          if (!turnId || tracked.currentTurnId === turnId) {
            tracked.currentTurnId = ''
          }
          tracked.activeAgentItemId = ''
          if (suppressed || (turnId && (tracked.suppressedTurnIds.delete(turnId) || this.hasLocalId('turn', turnId)))) {
            continue
          }
          const finalText = readStr(payload.last_agent_message)
          if (finalText && tracked.streamedAgentText.size === 0) {
            // Do not fabricate an item when item_completed / response_item already runs; turn/completed triggers thread reload.
          }
          emit('turn/completed', {
            threadId,
            turn: {
              id: turnId || `watcher-turn-${++tracked.ordinalCounter}`,
              status: payloadType === 'turn_aborted' ? 'interrupted' : 'completed',
              items: [],
            },
            executionSource: 'desktop',
          })
          emit('thread/status/changed', {
            threadId,
            status: { type: 'idle' },
            executionSource: 'desktop',
          })
          continue
        }

        const turnId = readTrimmedStr(payload.turn_id) || tracked.currentTurnId
        if (suppressed || (turnId && tracked.suppressedTurnIds.has(turnId))) {
          continue
        }

        if (payloadType === 'user_message') {
          const itemId = readTrimmedStr(payload.item_id) || `watcher-user-${++tracked.ordinalCounter}`
          const text = readStr(payload.message)
          if (!text || this.hasLocalId('item', itemId) || tracked.emittedCompletedIds.has(itemId)) continue
          tracked.emittedCompletedIds.add(itemId)
          emit('item/completed', {
            threadId,
            turnId,
            item: { type: 'userMessage', id: itemId, content: [{ type: 'text', text }] },
            executionSource: 'desktop',
          })
          continue
        }

        if (payloadType === 'agent_message_delta' || payloadType === 'agent_message') {
          const itemId = readTrimmedStr(payload.item_id) || (tracked.activeAgentItemId ||= `watcher-agent-${turnId || ++tracked.ordinalCounter}`)
          if (this.hasLocalId('item', itemId) || tracked.emittedCompletedIds.has(itemId)) continue
          if (!tracked.emittedStartedIds.has(itemId)) {
            tracked.emittedStartedIds.add(itemId)
            emit('item/started', {
              threadId,
              turnId,
              item: { type: 'agentMessage', id: itemId, text: '' },
              executionSource: 'desktop',
            })
          }
          if (payloadType === 'agent_message_delta') {
            const delta = readStr(payload.delta)
            if (delta) {
              const prev = tracked.streamedAgentText.get(itemId) ?? ''
              tracked.streamedAgentText.set(itemId, prev + delta)
              emit('item/agentMessage/delta', { threadId, turnId, itemId, delta, executionSource: 'desktop' })
            }
          } else {
            const fullText = readStr(payload.message)
            const prev = tracked.streamedAgentText.get(itemId) ?? ''
            if (fullText && fullText.startsWith(prev) && fullText.length > prev.length) {
              const delta = fullText.slice(prev.length)
              tracked.streamedAgentText.set(itemId, fullText)
              emit('item/agentMessage/delta', { threadId, turnId, itemId, delta, executionSource: 'desktop' })
            }
          }
          continue
        }

        if (payloadType === 'agent_reasoning_delta' || payloadType === 'agent_reasoning') {
          const itemId = readTrimmedStr(payload.item_id) || `watcher-reasoning-${turnId || 'active'}`
          if (this.hasLocalId('item', itemId) || tracked.emittedCompletedIds.has(itemId)) continue
          const nextDelta = payloadType === 'agent_reasoning_delta'
            ? readStr(payload.delta)
            : (() => {
                const fullText = readStr(payload.text)
                const prev = tracked.streamedReasoningText.get(itemId) ?? ''
                return fullText.startsWith(prev) && fullText.length > prev.length ? fullText.slice(prev.length) : ''
              })()
          if (nextDelta) {
            const prev = tracked.streamedReasoningText.get(itemId) ?? ''
            tracked.streamedReasoningText.set(itemId, prev + nextDelta)
            emit('item/reasoning/textDelta', { threadId, turnId, itemId, delta: nextDelta, executionSource: 'desktop' })
          }
          continue
        }

        if (payloadType === 'item_completed') {
          const item = asRecord(payload.item)
          const itemId = readTrimmedStr(item?.id)
          if (!item || !itemId || this.hasLocalId('item', itemId) || tracked.emittedCompletedIds.has(itemId)) {
            continue
          }
          const rawType = readTrimmedStr(item.type)
          const startedAtMs = payload.started_at_ms
          const completedAtMs = payload.completed_at_ms
          if (rawType === 'UserMessage' || rawType === 'userMessage') {
            tracked.emittedCompletedIds.add(itemId)
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'userMessage',
                id: itemId,
                content: normalizeUserMessageContent(item.content),
                ...(typeof startedAtMs === 'number' ? { startedAtMs } : {}),
                ...(typeof completedAtMs === 'number' ? { completedAtMs } : {}),
              },
              executionSource: 'desktop',
            })
          } else if (rawType === 'AgentMessage' || rawType === 'agentMessage') {
            const text = extractTextFromContentParts(item.content) || readStr(item.text)
            if (!text) continue
            tracked.emittedCompletedIds.add(itemId)
            if (tracked.activeAgentItemId === itemId) tracked.activeAgentItemId = ''
            const prev = tracked.streamedAgentText.get(itemId) ?? ''
            if (!tracked.emittedStartedIds.has(itemId)) {
              tracked.emittedStartedIds.add(itemId)
              emit('item/started', {
                threadId,
                turnId,
                item: { type: 'agentMessage', id: itemId, text: '' },
                executionSource: 'desktop',
              })
            }
            if (text.startsWith(prev) && text.length > prev.length) {
              emit('item/agentMessage/delta', {
                threadId,
                turnId,
                itemId,
                delta: text.slice(prev.length),
                executionSource: 'desktop',
              })
            }
            tracked.streamedAgentText.set(itemId, text)
            const phase = readTrimmedStr(item.phase)
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'agentMessage',
                id: itemId,
                text,
                ...(typeof startedAtMs === 'number' ? { startedAtMs } : {}),
                ...(typeof completedAtMs === 'number' ? { completedAtMs } : {}),
                ...(phase ? { phase } : {}),
              },
              executionSource: 'desktop',
            })
          } else if (rawType === 'Reasoning' || rawType === 'reasoning') {
            tracked.emittedCompletedIds.add(itemId)
            const summary = readStringArray(item.summary_text ?? item.summary)
            const content = readStringArray(item.raw_content ?? item.content)
            emit('item/completed', {
              threadId,
              turnId,
              item: { type: 'reasoning', id: itemId, summary, content },
              executionSource: 'desktop',
            })
          } else if (rawType === 'CommandExecution' || rawType === 'commandExecution') {
            tracked.emittedCompletedIds.add(itemId)
            const rawStatus = readTrimmedStr(item.status).toLowerCase()
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'commandExecution',
                id: itemId,
                command: stringifyCommand(item.command),
                cwd: readStr(item.cwd),
                status: rawStatus || 'completed',
                aggregatedOutput: readStr(item.aggregated_output ?? item.aggregatedOutput),
                exitCode: typeof item.exit_code === 'number' ? item.exit_code : typeof item.exitCode === 'number' ? item.exitCode : null,
                ...(typeof item.duration_ms === 'number'
                  ? { durationMs: item.duration_ms }
                  : typeof item.durationMs === 'number'
                    ? { durationMs: item.durationMs }
                    : {}),
              },
              executionSource: 'desktop',
            })
          } else if (rawType === 'FileChange' || rawType === 'fileChange') {
            tracked.emittedCompletedIds.add(itemId)
            const rawStatus = readTrimmedStr(item.status).toLowerCase()
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'fileChange',
                id: itemId,
                changes: Array.isArray(item.changes) ? item.changes : [],
                status: rawStatus || 'completed',
              },
              executionSource: 'desktop',
            })
          } else if (rawType === 'McpToolCall' || rawType === 'mcpToolCall') {
            tracked.emittedCompletedIds.add(itemId)
            const rawStatus = readTrimmedStr(item.status).toLowerCase()
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'mcpToolCall',
                id: itemId,
                server: readStr(item.server),
                tool: readStr(item.tool),
                arguments: item.arguments ?? null,
                status: rawStatus || 'completed',
                result: item.result ?? null,
              },
              executionSource: 'desktop',
            })
          } else if (rawType === 'ContextCompaction' || rawType === 'contextCompaction') {
            tracked.emittedCompletedIds.add(itemId)
            emit('item/completed', {
              threadId,
              turnId,
              item: { type: 'contextCompaction', id: itemId },
              executionSource: 'desktop',
            })
          }
        }
        continue
      }

      if (entryType === 'response_item') {
        const turnId = tracked.currentTurnId
        if (suppressed || (turnId && tracked.suppressedTurnIds.has(turnId))) continue
        if (readTrimmedStr(payload.type) === 'message' && readTrimmedStr(payload.role) === 'assistant') {
          const itemId = readTrimmedStr(payload.id)
          const text = extractTextFromContentParts(payload.content)
          if (!itemId || !text || this.hasLocalId('item', itemId) || tracked.emittedCompletedIds.has(itemId)) {
            continue
          }
          tracked.emittedCompletedIds.add(itemId)
          const prev = tracked.streamedAgentText.get(itemId) ?? ''
          if (!tracked.emittedStartedIds.has(itemId)) {
            tracked.emittedStartedIds.add(itemId)
            emit('item/started', {
              threadId,
              turnId,
              item: { type: 'agentMessage', id: itemId, text: '' },
              executionSource: 'desktop',
            })
          }
          if (text.startsWith(prev) && text.length > prev.length) {
            emit('item/agentMessage/delta', {
              threadId,
              turnId,
              itemId,
              delta: text.slice(prev.length),
              executionSource: 'desktop',
            })
          }
          tracked.streamedAgentText.set(itemId, text)
          const phase = readTrimmedStr(payload.phase)
          emit('item/completed', {
            threadId,
            turnId,
            item: {
              type: 'agentMessage',
              id: itemId,
              text,
              ...(phase ? { phase } : {}),
            },
            executionSource: 'desktop',
          })
        }
      }
    }

    if (emittedForThread && emittedThreadId) {
      this.options.onThreadChanged?.(emittedThreadId)
      if (emittedThreadSummaryEvent) {
        this.options.onNotification({
          method: 'web/thread/desktopUpdated',
          params: {
            threadId: emittedThreadId,
            status: tracked.currentTurnId ? { type: 'active', activeFlags: [] } : { type: 'idle' },
            turnId: tracked.currentTurnId || null,
            executionSource: 'desktop',
          },
        })
        this.options.onNotification({
          method: 'thread/updated',
          params: { threadId: emittedThreadId, executionSource: 'desktop' },
        })
      }
    }
  }
}
