import type { UiFileChange } from '../types/codex'
import { CODE_LANGUAGE_ALIASES } from './markdownRenderer'

export type DiffViewerLineKind = 'meta' | 'hunk' | 'add' | 'remove' | 'context'

export type DiffViewerLine = {
  key: string
  kind: DiffViewerLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

const STRUCTURED_UNIFIED_DIFF_REGEX = /^diff --git |^@@ |^--- |^\+\+\+ |^[ +-]|^\*\*\* (?:Move to:|End of File)/mu
const DIFF_HUNK_LINE_REGEX = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u

export function fileChangeKey(change: UiFileChange): string {
  return `${change.path}\u0000${change.movedToPath ?? ''}`
}

export function inferDiffViewerLanguage(change: UiFileChange): string {
  const targetPath = change.movedToPath || change.path
  const extension = targetPath.split('.').pop()?.toLowerCase() ?? ''
  return CODE_LANGUAGE_ALIASES[extension] ?? extension ?? ''
}

export function hasStructuredUnifiedDiff(change: UiFileChange): boolean {
  return change.operation === 'update' && STRUCTURED_UNIFIED_DIFF_REGEX.test(change.diff)
}

export function buildSyntheticDiffLines(change: UiFileChange): DiffViewerLine[] {
  const normalized = change.diff.includes('\r') ? change.diff.replace(/\r\n/g, '\n') : change.diff
  const lines = normalized.length > 0 ? normalized.split('\n') : []
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  const keyPrefix = `${fileChangeKey(change)}:synthetic:`
  const isDelete = change.operation === 'delete'
  return lines.map((line, index) => ({
    key: `${keyPrefix}${index}`,
    kind: isDelete ? 'remove' : 'add',
    oldLine: isDelete ? index + 1 : null,
    newLine: isDelete ? null : index + 1,
    text: line,
  }))
}

export function buildUnifiedDiffLines(change: UiFileChange): DiffViewerLine[] {
  const normalized = change.diff.includes('\r') ? change.diff.replace(/\r\n/g, '\n') : change.diff
  const lines = normalized.length > 0 ? normalized.split('\n') : []
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const keyPrefix = fileChangeKey(change)
  const output: DiffViewerLine[] = []
  let oldLine = 0
  let newLine = 0

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const hunkMatch = line.match(DIFF_HUNK_LINE_REGEX)
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1])
      newLine = Number(hunkMatch[2])
      output.push({
        key: `${keyPrefix}:hunk:${index}`,
        kind: 'hunk',
        oldLine: null,
        newLine: null,
        text: line,
      })
      continue
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      output.push({
        key: `${keyPrefix}:add:${index}`,
        kind: 'add',
        oldLine: null,
        newLine,
        text: line.slice(1),
      })
      newLine += 1
      continue
    }

    if (line.startsWith('-') && !line.startsWith('---')) {
      output.push({
        key: `${keyPrefix}:remove:${index}`,
        kind: 'remove',
        oldLine,
        newLine: null,
        text: line.slice(1),
      })
      oldLine += 1
      continue
    }

    if (line.startsWith(' ')) {
      output.push({
        key: `${keyPrefix}:context:${index}`,
        kind: 'context',
        oldLine,
        newLine,
        text: line.slice(1),
      })
      oldLine += 1
      newLine += 1
      continue
    }

    output.push({
      key: `${keyPrefix}:meta:${index}`,
      kind: 'meta',
      oldLine: null,
      newLine: null,
      text: line,
    })
  }

  return output
}

export function buildDiffViewerLines(change: UiFileChange | null): DiffViewerLine[] {
  if (!change || !change.diff.trim()) return []
  return hasStructuredUnifiedDiff(change)
    ? buildUnifiedDiffLines(change)
    : buildSyntheticDiffLines(change)
}

export function hasDiffViewerContent(change: UiFileChange | null): boolean {
  return Boolean(change?.diff.trim())
}

export function diffViewerMarker(line: DiffViewerLine): string {
  if (line.kind === 'add') return '+'
  if (line.kind === 'remove') return '-'
  if (line.kind === 'hunk') return '@@'
  return ''
}
