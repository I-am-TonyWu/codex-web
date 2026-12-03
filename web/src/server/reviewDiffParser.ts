import { join } from 'node:path'

export type ReviewDiffLine = {
  key: string
  kind: 'meta' | 'hunk' | 'add' | 'remove' | 'context'
  text: string
  oldLine: number | null
  newLine: number | null
}

export type ReviewSnapshotHunk = {
  id: string
  header: string
  patch: string
  addedLineCount: number
  removedLineCount: number
  oldStart: number | null
  oldLineCount: number
  newStart: number | null
  newLineCount: number
  lines: ReviewDiffLine[]
}

export type ReviewSnapshotFile = {
  id: string
  path: string
  absolutePath: string
  previousPath: string | null
  previousAbsolutePath: string | null
  operation: 'add' | 'delete' | 'update' | 'rename'
  addedLineCount: number
  removedLineCount: number
  diff: string
  hunks: ReviewSnapshotHunk[]
}

const HUNK_HEADER_REGEX = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u
const DIFF_GIT_QUOTED_REGEX = /^diff --git "a\/(.+?)" "b\/(.+?)"$/u
const DIFF_GIT_PLAIN_REGEX = /^diff --git a\/(.+?) b\/(.+)$/u

export function normalizeDiffPath(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '/dev/null') return null
  const unwrapped =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1')
      : trimmed
  if (!unwrapped || unwrapped === '/dev/null') return null
  if (unwrapped.startsWith('a/') || unwrapped.startsWith('b/')) {
    return unwrapped.slice(2)
  }
  return unwrapped
}

export function filePathFromDiffHeader(line: string, side: 'old' | 'new'): string | null {
  const prefix = side === 'old' ? '--- ' : '+++ '
  if (!line.startsWith(prefix)) return null
  return normalizeDiffPath(line.slice(prefix.length))
}

export function parseDiffGitLine(line: string): { oldPath: string | null; newPath: string | null } {
  const quoted = line.match(DIFF_GIT_QUOTED_REGEX)
  if (quoted) {
    return {
      oldPath: normalizeDiffPath(`a/${quoted[1] ?? ''}`),
      newPath: normalizeDiffPath(`b/${quoted[2] ?? ''}`),
    }
  }
  const plain = line.match(DIFF_GIT_PLAIN_REGEX)
  if (plain) {
    return {
      oldPath: normalizeDiffPath(`a/${plain[1] ?? ''}`),
      newPath: normalizeDiffPath(`b/${plain[2] ?? ''}`),
    }
  }
  return { oldPath: null, newPath: null }
}

export function buildReviewDiffLines(
  fileId: string,
  hunkId: string,
  lines: string[],
  headerMatch?: RegExpMatchArray | null,
): {
  addedLineCount: number
  removedLineCount: number
  lines: ReviewDiffLine[]
} {
  const output: ReviewDiffLine[] = new Array(lines.length)
  let addedLineCount = 0
  let removedLineCount = 0
  let oldLine: number | null = null
  let newLine: number | null = null

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (index === 0) {
      const match = headerMatch !== undefined ? headerMatch : line.match(HUNK_HEADER_REGEX)
      if (match) {
        oldLine = Number(match[1])
        newLine = Number(match[3])
      }
      output[index] = {
        key: `${fileId}:${hunkId}:header`,
        kind: 'hunk',
        text: line,
        oldLine: null,
        newLine: null,
      }
      continue
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      output[index] = {
        key: `${fileId}:${hunkId}:add:${index}`,
        kind: 'add',
        text: line.slice(1),
        oldLine: null,
        newLine,
      }
      addedLineCount += 1
      newLine = newLine === null ? null : newLine + 1
      continue
    }

    if (line.startsWith('-') && !line.startsWith('---')) {
      output[index] = {
        key: `${fileId}:${hunkId}:remove:${index}`,
        kind: 'remove',
        text: line.slice(1),
        oldLine,
        newLine: null,
      }
      removedLineCount += 1
      oldLine = oldLine === null ? null : oldLine + 1
      continue
    }

    if (line.startsWith('\\')) {
      output[index] = {
        key: `${fileId}:${hunkId}:meta:${index}`,
        kind: 'meta',
        text: line,
        oldLine: null,
        newLine: null,
      }
      continue
    }

    output[index] = {
      key: `${fileId}:${hunkId}:context:${index}`,
      kind: 'context',
      text: line.startsWith(' ') ? line.slice(1) : line,
      oldLine,
      newLine,
    }
    oldLine = oldLine === null ? null : oldLine + 1
    newLine = newLine === null ? null : newLine + 1
  }

  return { addedLineCount, removedLineCount, lines: output }
}

/**
 * Split git diff output into per-file line arrays in a single linear index scan.
 */
export function parseDiffBlocks(diffText: string): string[][] {
  const trimmed = diffText.trim()
  if (!trimmed) return []
  const len = trimmed.length
  const blocks: string[][] = []
  let current: string[] = []
  let start = 0

  while (start < len) {
    const nl = trimmed.indexOf('\n', start)
    const end = nl === -1 ? len : nl
    const sliceEnd = end > start && trimmed.charCodeAt(end - 1) === 13 ? end - 1 : end
    const line = trimmed.slice(start, sliceEnd)

    if (line.startsWith('diff --git ')) {
      if (current.length > 0) {
        blocks.push(current)
      }
      current = [line]
    } else if (current.length > 0) {
      current.push(line)
    }

    if (nl === -1) break
    start = nl + 1
  }

  if (current.length > 0) {
    blocks.push(current)
  }
  return blocks
}

function serializePatch(lines: string[]): string {
  if (lines.length === 0) return ''
  return `${lines.join('\n')}\n`
}

export function parseReviewSnapshotFile(
  repoRoot: string,
  blockLines: string[],
  fileIndex: number,
): ReviewSnapshotFile | null {
  if (blockLines.length === 0) return null

  let oldPath: string | null = null
  let newPath: string | null = null
  let renameFrom: string | null = null
  let renameTo: string | null = null
  let operation: ReviewSnapshotFile['operation'] = 'update'

  let firstHunkIndex = -1
  for (let i = 0; i < blockLines.length; i += 1) {
    if (blockLines[i]!.startsWith('@@ ')) {
      firstHunkIndex = i
      break
    }
  }
  const headerEnd = firstHunkIndex >= 0 ? firstHunkIndex : blockLines.length

  for (let i = 0; i < headerEnd; i += 1) {
    const line = blockLines[i]!
    if (line.startsWith('diff --git ')) {
      const parsed = parseDiffGitLine(line)
      oldPath = parsed.oldPath ?? oldPath
      newPath = parsed.newPath ?? newPath
      continue
    }
    if (line.startsWith('rename from ')) {
      renameFrom = normalizeDiffPath(line.slice('rename from '.length))
      operation = 'rename'
      continue
    }
    if (line.startsWith('rename to ')) {
      renameTo = normalizeDiffPath(line.slice('rename to '.length))
      operation = 'rename'
      continue
    }
    if (line.startsWith('new file mode ')) {
      operation = 'add'
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      operation = 'delete'
      continue
    }
    const headerOldPath = filePathFromDiffHeader(line, 'old')
    if (headerOldPath !== null) {
      oldPath = headerOldPath
      continue
    }
    const headerNewPath = filePathFromDiffHeader(line, 'new')
    if (headerNewPath !== null) {
      newPath = headerNewPath
    }
  }

  const previousPath = renameFrom ?? oldPath
  const resolvedPath = renameTo ?? newPath ?? oldPath
  if (!resolvedPath) return null

  if (operation === 'update') {
    if (!previousPath) {
      operation = 'add'
    } else if (!newPath) {
      operation = 'delete'
    }
  }

  const headerPrefix = blockLines.slice(0, headerEnd).join('\n')
  const hunks: ReviewSnapshotHunk[] = []
  let addedLineCount = 0
  let removedLineCount = 0

  if (firstHunkIndex >= 0) {
    let currentHunk: string[] = []
    let hunkCounter = 0
    const flushHunk = () => {
      if (currentHunk.length === 0) return
      const header = currentHunk[0] ?? ''
      const match = header.match(HUNK_HEADER_REGEX)
      const hunkId = `review-hunk:${fileIndex}:${hunkCounter}`
      const rendered = buildReviewDiffLines(`review-file:${fileIndex}`, hunkId, currentHunk, match)
      const hunkPatchBody = `${headerPrefix}\n${currentHunk.join('\n')}\n`
      hunks.push({
        id: hunkId,
        header,
        patch: hunkPatchBody,
        addedLineCount: rendered.addedLineCount,
        removedLineCount: rendered.removedLineCount,
        oldStart: match ? Number(match[1]) : null,
        oldLineCount: match ? Number(match[2] ?? '1') : 0,
        newStart: match ? Number(match[3]) : null,
        newLineCount: match ? Number(match[4] ?? '1') : 0,
        lines: rendered.lines,
      })
      addedLineCount += rendered.addedLineCount
      removedLineCount += rendered.removedLineCount
      currentHunk = []
      hunkCounter += 1
    }

    for (let index = firstHunkIndex; index < blockLines.length; index += 1) {
      const line = blockLines[index] ?? ''
      if (line.startsWith('@@ ')) {
        flushHunk()
        currentHunk = [line]
        continue
      }
      if (currentHunk.length > 0) {
        currentHunk.push(line)
      }
    }
    flushHunk()
  }

  return {
    id: `review-file:${fileIndex}`,
    path: resolvedPath,
    absolutePath: join(repoRoot, resolvedPath),
    previousPath: previousPath && previousPath !== resolvedPath ? previousPath : null,
    previousAbsolutePath: previousPath && previousPath !== resolvedPath ? join(repoRoot, previousPath) : null,
    operation,
    addedLineCount,
    removedLineCount,
    diff: serializePatch(blockLines),
    hunks,
  }
}

export function parseReviewSnapshotFiles(repoRoot: string, diffText: string): ReviewSnapshotFile[] {
  const blocks = parseDiffBlocks(diffText)
  const files: ReviewSnapshotFile[] = []
  for (let i = 0; i < blocks.length; i += 1) {
    const parsed = parseReviewSnapshotFile(repoRoot, blocks[i]!, i)
    if (parsed) files.push(parsed)
  }
  return files
}
