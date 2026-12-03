import { spawn } from 'node:child_process'
import { resolveRipgrepCommand } from '../commandResolution.js'

export type ComposerFileCandidate = {
  path: string
}

type IndexedFileEntry = {
  path: string
  lowerPath: string
  baseName: string
}

type DirectoryFileIndex = {
  expiresAt: number
  entries: IndexedFileEntry[]
}

const INDEX_TTL_MS = 8_000
const INDEX_CACHE_LIMIT = 24

const fileIndexCache = new Map<string, DirectoryFileIndex>()
const inFlightIndexBuilds = new Map<string, Promise<IndexedFileEntry[]>>()

export function scoreFileCandidate(path: string, query: string): number {
  if (!query) return 0
  const lowerPath = path.toLowerCase()
  const lowerQuery = query.toLowerCase()
  const baseName = lowerPath.slice(lowerPath.lastIndexOf('/') + 1)
  return scoreIndexedEntry(lowerPath, baseName, lowerQuery)
}

function scoreIndexedEntry(lowerPath: string, baseName: string, lowerQuery: string): number {
  if (!lowerQuery) return 0
  if (baseName === lowerQuery) return 0
  if (baseName.startsWith(lowerQuery)) return 1
  if (baseName.includes(lowerQuery)) return 2
  if (lowerPath.includes(`/${lowerQuery}`)) return 3
  if (lowerPath.includes(lowerQuery)) return 4
  return 10
}

export function buildIndexedFileEntries(paths: string[]): IndexedFileEntry[] {
  const entries = new Array<IndexedFileEntry>(paths.length)
  for (let i = 0; i < paths.length; i += 1) {
    const filePath = paths[i]!
    const lowerPath = filePath.toLowerCase()
    const baseName = lowerPath.slice(lowerPath.lastIndexOf('/') + 1)
    entries[i] = { path: filePath, lowerPath, baseName }
  }
  return entries
}

/**
 * Select top-K matching files by bucketed score (0..4) and lexicographical path order.
 */
export function selectTopComposerFiles(
  entries: readonly IndexedFileEntry[],
  query: string,
  limit: number,
): ComposerFileCandidate[] {
  if (!query) {
    const out: ComposerFileCandidate[] = []
    const sorted = entries.map((entry) => entry.path).sort((a, b) => a.localeCompare(b))
    const end = Math.min(limit, sorted.length)
    for (let i = 0; i < end; i += 1) {
      out.push({ path: sorted[i]! })
    }
    return out
  }

  const lowerQuery = query.toLowerCase()
  const buckets: string[][] = [[], [], [], [], []]

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const score = scoreIndexedEntry(entry.lowerPath, entry.baseName, lowerQuery)
    if (score <= 4) {
      buckets[score]!.push(entry.path)
    }
  }

  const results: ComposerFileCandidate[] = []
  for (let score = 0; score < buckets.length && results.length < limit; score += 1) {
    const bucket = buckets[score]!
    if (bucket.length === 0) continue
    bucket.sort((a, b) => a.localeCompare(b))
    const remaining = limit - results.length
    const count = Math.min(bucket.length, remaining)
    for (let i = 0; i < count; i += 1) {
      results.push({ path: bucket[i]! })
    }
  }
  return results
}

export async function listFilesWithRipgrep(cwd: string): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const ripgrepCommand = resolveRipgrepCommand()
    if (!ripgrepCommand) {
      reject(new Error('ripgrep (rg) is not available'))
      return
    }

    const proc = spawn(ripgrepCommand, ['--files', '--hidden', '-g', '!.git', '-g', '!node_modules'], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    proc.stdout.on('data', (chunk: Buffer) => { stdoutChunks.push(chunk) })
    proc.stderr.on('data', (chunk: Buffer) => { stderrChunks.push(chunk) })
    proc.on('error', reject)
    proc.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      if (code === 0) {
        const rows: string[] = []
        let start = 0
        while (start <= stdout.length) {
          const nl = stdout.indexOf('\n', start)
          const end = nl === -1 ? stdout.length : nl
          const trimmed = stdout.slice(start, end).trim()
          if (trimmed) rows.push(trimmed)
          if (nl === -1) break
          start = nl + 1
        }
        resolve(rows)
        return
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const details = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n')
      reject(new Error(details || 'rg --files failed'))
    })
  })
}

async function getIndexedFilesForDirectory(
  cwd: string,
  listFiles: (dir: string) => Promise<string[]>,
  now: () => number,
): Promise<IndexedFileEntry[]> {
  const currentTime = now()
  const cached = fileIndexCache.get(cwd)
  if (cached && cached.expiresAt > currentTime) {
    fileIndexCache.delete(cwd)
    fileIndexCache.set(cwd, cached)
    return cached.entries
  }

  const existingFlight = inFlightIndexBuilds.get(cwd)
  if (existingFlight) return existingFlight

  const buildPromise = (async () => {
    const paths = await listFiles(cwd)
    const entries = buildIndexedFileEntries(paths)
    fileIndexCache.set(cwd, {
      expiresAt: now() + INDEX_TTL_MS,
      entries,
    })
    if (fileIndexCache.size > INDEX_CACHE_LIMIT) {
      const oldestKey = fileIndexCache.keys().next().value
      if (oldestKey !== undefined) fileIndexCache.delete(oldestKey)
    }
    return entries
  })().finally(() => {
    inFlightIndexBuilds.delete(cwd)
  })

  inFlightIndexBuilds.set(cwd, buildPromise)
  return buildPromise
}

export async function searchComposerFiles(
  cwd: string,
  query: string,
  limit: number,
  options: { listFiles?: (dir: string) => Promise<string[]>; now?: () => number } = {},
): Promise<ComposerFileCandidate[]> {
  const entries = await getIndexedFilesForDirectory(
    cwd,
    options.listFiles ?? listFilesWithRipgrep,
    options.now ?? Date.now,
  )
  return selectTopComposerFiles(entries, query, limit)
}

export function invalidateComposerFileIndex(cwd?: string): void {
  if (cwd) {
    fileIndexCache.delete(cwd)
    return
  }
  fileIndexCache.clear()
}
