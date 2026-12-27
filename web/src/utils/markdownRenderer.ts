import { isMermaidLanguage } from './mermaidRenderer'

export type HighlightJsLike = {
  getLanguage: (name: string) => unknown
  highlight: (code: string, options: { language: string; ignoreIllegals?: boolean }) => { value: string }
}

export type InlineSegment =
  | { kind: 'text'; value: string }
  | { kind: 'bold'; value: string }
  | { kind: 'italic'; value: string }
  | { kind: 'strikethrough'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'url'; value: string; href: string }
  | { kind: 'file'; value: string; path: string; displayPath: string; downloadName: string }

export type TaskListItem = {
  text: string
  checked: boolean
}

export type TableAlignment = 'left' | 'center' | 'right' | null

export type ListItem = {
  paragraphs: string[]
  children?: MessageBlock[]
}

export type MessageBlock =
  | { kind: 'paragraph'; value: string }
  | { kind: 'heading'; level: number; value: string }
  | { kind: 'blockquote'; value: string }
  | { kind: 'unorderedList'; items: ListItem[] }
  | { kind: 'taskList'; items: TaskListItem[] }
  | { kind: 'orderedList'; items: ListItem[]; start: number }
  | { kind: 'table'; headers: string[]; rows: string[][]; alignments: TableAlignment[] }
  | { kind: 'codeBlock'; language: string; value: string }
  | { kind: 'thematicBreak' }
  | { kind: 'image'; url: string; alt: string; markdown: string }

export const CODE_LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  py: 'python',
  rb: 'ruby',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  md: 'markdown',
  'c++': 'cpp',
  'c#': 'csharp',
  ps1: 'powershell',
}

const WRAPPER_PAIRS: Record<string, string> = {
  '(': ')',
  '[': ']',
  '{': '}',
  '<': '>',
  '"': '"',
  '\'': '\'',
  '`': '`',
  '“': '”',
  '‘': '’',
}

const HTML_ESCAPE_TEST_REGEX = /[&<>"']/
const HTML_ESCAPE_REPLACE_REGEX = /[&<>"']/g
const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;',
}

const PLAIN_LINK_PATTERN = /(?<![\w/])(?:[A-Za-z]:[\\/])[^\n<>"'\x60，。；：！？、|:*?]+?\.[a-zA-Z0-9]{1,12}(?=$|\.(?=\s|$)|[\s,;!?，。；：！？、|）)\]】*])|(?:codex:\/\/threads\/|conversation:\/\/)[A-Za-z0-9-]+|https?:\/\/[^\s<>"'`，。；：！？、()[\]{}「」『』《》]+|file:\/\/[^\n<>"'`，。；：！？、[\]{}「」『』《》]+|["'](?:[A-Za-z]:[\\/]|~\/|\.{1,2}\/|\/)[^\n"']+["']|`(?:[A-Za-z]:[\\/]|~\/|\.{1,2}\/|\/)[^`\n]+`/gu
const TRAILING_PUNCT_REGEX = /[.,;:!?，。；：！？、]$/u
const URL_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u
const HTTP_URL_PREFIX_REGEX = /^https?:\/\//u
const HTTP_URL_EXACT_REGEX = /^https?:\/\/[^\s]+$/u
const WINDOWS_ABS_REGEX = /^[A-Za-z]:[\\/]/u
const BARE_FILENAME_REGEX = /^[A-Za-z0-9._@() -]+\.[A-Za-z0-9]{1,12}$/u
const BARE_REL_PATH_REGEX = /^[A-Za-z0-9._@() -]+(?:[\\/][A-Za-z0-9._@() -]+)+$/u
const HASH_LINE_REF_REGEX = /^(.*)#L(\d+)(?:C\d+)?$/u
const COLON_LINE_REF_REGEX = /^(.*):(\d+)(?::\d+)?$/u
const LOCAL_THREAD_URL_REGEX = /^(?:codex:\/\/threads\/|conversation:\/\/)([A-Za-z0-9-]+)$/u
const UNIX_USER_HOME_REGEX = /^\/Users\/([^/]+)/u
const LINUX_USER_HOME_REGEX = /^\/home\/([^/]+)/u
const DRIVE_PATH_SPLIT_REGEX = /^([A-Za-z]:)(\/.*)?$/u
const LEADING_WS_REGEX = /^\s*/u
const LEADING_SINGLE_WS_REGEX = /^\s/u
const TRAILING_SINGLE_WS_REGEX = /\s$/u
const HEADING_REGEX = /^\s{0,3}(#{1,6})\s+(.+)$/u
const BLOCKQUOTE_REGEX = /^\s{0,3}>\s?(.*)$/u
const UNORDERED_ITEM_REGEX = /^\s*[-*+]\s+(.+)$/u
const UNORDERED_ITEM_MATCH_REGEX = /^(\s*)[-*+]\s+(.+)$/u
const TASK_ITEM_REGEX = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/u
const TASK_ITEM_MATCH_REGEX = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/u
const ORDERED_ITEM_MATCH_REGEX = /^(\s*)(\d+)[.)]\s+(.+)$/u
const THEMATIC_BREAK_REGEX = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/u
const FENCE_START_REGEX = /^\s{0,3}(```+|~~~+)\s*([^\s`~][^`]*)?\s*$/u
const TABLE_ALIGNMENT_REGEX = /^:?-{3,}:?$/u
const IMAGE_BLOCK_PATTERN = /!\[([^\]]*)\]\(([^)\n]+)\)/gu

const MESSAGE_BLOCK_CACHE_LIMIT = 300
const INLINE_SEGMENT_CACHE_LIMIT = 1200
const MARKDOWN_HTML_CACHE_LIMIT = 300
const HIGHLIGHT_HTML_CACHE_LIMIT = 250

type MessageBlockCacheEntry = { text: string; cwd: string; blocks: MessageBlock[] }
type MarkdownHtmlCacheEntry = { text: string; cwd: string; highlightVersion: number; html: string }

export class MarkdownRenderState {
  readonly messageBlockCache = new Map<string, MessageBlockCacheEntry>()
  readonly inlineSegmentCache = new Map<string, InlineSegment[]>()
  readonly markdownHtmlCache = new Map<string, MarkdownHtmlCacheEntry>()
  readonly highlightHtmlCache = new Map<string, string>()

  clear(): void {
    this.messageBlockCache.clear()
    this.inlineSegmentCache.clear()
    this.markdownHtmlCache.clear()
    this.highlightHtmlCache.clear()
  }
}

export function setBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): V {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldestKey = cache.keys().next().value as K | undefined
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
  return value
}

export function escapeHtml(value: string): string {
  if (!value || !HTML_ESCAPE_TEST_REGEX.test(value)) return value
  return value.replace(HTML_ESCAPE_REPLACE_REGEX, (ch) => HTML_ESCAPE_MAP[ch]!)
}

export function normalizeCodeLanguage(language: string): string {
  const token = language.trim().split(/\s+/u)[0]?.toLowerCase() ?? ''
  if (!token) return ''
  return CODE_LANGUAGE_ALIASES[token] ?? token
}

function isFilePath(value: string): boolean {
  if (!value || value.includes('\r') || value.includes('\n')) return false
  if (value.endsWith('/') || value.endsWith('\\')) return false
  if (URL_SCHEME_REGEX.test(value)) return false

  if (
    value.startsWith('/')
    || WINDOWS_ABS_REGEX.test(value)
    || value.startsWith('./')
    || value.startsWith('../')
    || value.startsWith('~/')
  ) {
    return true
  }

  if (BARE_FILENAME_REGEX.test(value)) return true
  return BARE_REL_PATH_REGEX.test(value)
}

function fileSegment(value: string, ref: { path: string; line: number | null }): InlineSegment {
  const name = getBasename(ref.path)
  const displayPath = ref.line ? name + ':' + ref.line : name
  // Preserve navigation to source lines and folders, including the existing context menu.
  const downloadName = !ref.line && /\.[^.\s]+$/u.test(name) ? name : ''
  return { kind: 'file', value, path: ref.path, displayPath, downloadName }
}

export function getBasename(pathValue: string): string {
  const normalized = pathValue.includes('\\') ? pathValue.replace(/\\/gu, '/') : pathValue
  const name = normalized.split('/').filter(Boolean).pop()
  return name || pathValue
}

export function normalizePathSeparators(pathValue: string): string {
  return pathValue.includes('\\') ? pathValue.replace(/\\/gu, '/') : pathValue
}

function normalizeFileUrlToPath(pathValue: string): string {
  if (!pathValue.startsWith('file://')) return pathValue
  let stripped = pathValue.replace(/^file:\/\//u, '')
  try {
    stripped = decodeURIComponent(stripped)
  } catch {
    // Keep best-effort path if decoding fails.
  }
  if (/^\/[A-Za-z]:\//u.test(stripped)) {
    stripped = stripped.slice(1)
  }
  return stripped
}

function inferHomeFromCwd(cwd: string): string {
  const normalized = normalizePathSeparators(cwd)
  const userMatch = normalized.match(UNIX_USER_HOME_REGEX)
  if (userMatch) return `/Users/${userMatch[1]}`
  const homeMatch = normalized.match(LINUX_USER_HOME_REGEX)
  if (homeMatch) return `/home/${homeMatch[1]}`
  return ''
}

export function normalizePathDots(pathValue: string): string {
  const normalized = normalizePathSeparators(pathValue)
  if (!normalized) return normalized

  let root = ''
  let rest = normalized
  const driveMatch = rest.match(DRIVE_PATH_SPLIT_REGEX)
  if (driveMatch) {
    root = `${driveMatch[1]}/`
    rest = (driveMatch[2] ?? '').replace(/^\/+/u, '')
  } else if (rest.startsWith('/')) {
    root = '/'
    rest = rest.slice(1)
  }

  const parts = rest.split('/').filter(Boolean)
  const stack: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(part)
  }

  const joined = stack.join('/')
  if (root) return `${root}${joined}`.replace(/\/+$/u, '') || root
  return joined || normalized
}

export function resolveRelativePath(pathValue: string, cwd: string): string {
  const normalizedPath = normalizePathSeparators(normalizeFileUrlToPath(pathValue.trim()))
  if (!normalizedPath) return ''

  if (normalizedPath.startsWith('/') || WINDOWS_ABS_REGEX.test(normalizedPath)) {
    return normalizePathDots(normalizedPath)
  }

  if (normalizedPath.startsWith('~/')) {
    const homeBase = inferHomeFromCwd(cwd)
    if (homeBase) {
      return normalizePathDots(`${homeBase}/${normalizedPath.slice(2)}`)
    }
  }

  const base = normalizePathSeparators(cwd.trim())
  if (!base) return normalizePathDots(normalizedPath)
  return normalizePathDots(`${base.replace(/\/+$/u, '')}/${normalizedPath}`)
}

export function trimLinkWrappers(value: string): { core: string; leading: string; trailing: string } {
  let core = value
  let leading = ''
  let trailing = ''

  while (core.length > 0) {
    const opening = core[0]!
    const closing = Object.prototype.hasOwnProperty.call(WRAPPER_PAIRS, opening) ? WRAPPER_PAIRS[opening] : ''
    if (!closing || !core.endsWith(closing)) break
    leading += opening
    trailing += closing
    core = core.slice(1, -1)
  }

  return { core, leading, trailing }
}

export function parseFileReference(value: string): { path: string; line: number | null } | null {
  if (!value) return null

  let pathValue = value.trim()
  pathValue = trimLinkWrappers(pathValue).core.trim()
  let line: number | null = null

  const hashLineMatch = pathValue.match(HASH_LINE_REF_REGEX)
  if (hashLineMatch) {
    pathValue = hashLineMatch[1]!
    line = Number(hashLineMatch[2])
  } else {
    const colonLineMatch = pathValue.match(COLON_LINE_REF_REGEX)
    if (colonLineMatch) {
      pathValue = colonLineMatch[1]!
      line = Number(colonLineMatch[2])
    }
  }

  pathValue = normalizeFileUrlToPath(pathValue)
  if (!isFilePath(pathValue)) return null
  return { path: pathValue, line }
}

function countAsterisksBefore(value: string, endIndex: number, minIndex: number): number {
  let count = 0
  let index = endIndex - 1
  while (index >= minIndex && value[index] === '*') {
    count += 1
    index -= 1
  }
  return count
}

function countAsterisksAfter(value: string, startIndex: number): number {
  let count = 0
  let index = startIndex
  while (index < value.length && value[index] === '*') {
    count += 1
    index += 1
  }
  return count
}

function readAsteriskLinkWrapper(
  source: string,
  matchStart: number,
  matchEnd: number,
  cursor: number,
  matchedToken: string,
): { segmentStart: number; segmentEnd: number; tokenEndTrim: number } | null {
  const leadingCount = countAsterisksBefore(source, matchStart, cursor)
  if (leadingCount < 2) return null

  const trailingOutsideCount = countAsterisksAfter(source, matchEnd)
  if (trailingOutsideCount >= leadingCount) {
    return {
      segmentStart: matchStart - leadingCount,
      segmentEnd: matchEnd + leadingCount,
      tokenEndTrim: 0,
    }
  }

  const trailingInsideCount = countAsterisksBefore(matchedToken, matchedToken.length, 0)
  if (trailingInsideCount >= leadingCount) {
    return {
      segmentStart: matchStart - leadingCount,
      segmentEnd: matchEnd,
      tokenEndTrim: leadingCount,
    }
  }

  return null
}

function parseMarkdownLinkToken(value: string): { label: string; target: string } | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(')')) return null
  const labelCloseIndex = trimmed.indexOf(']')
  if (labelCloseIndex <= 1 || trimmed[labelCloseIndex + 1] !== '(') return null
  const labelRaw = trimmed.slice(1, labelCloseIndex).trim()
  const targetRaw = trimmed.slice(labelCloseIndex + 2, -1).trim()
  if (labelRaw.includes('\n') || targetRaw.includes('\n')) return null
  const label = trimLinkWrappers(labelRaw).core.trim() || labelRaw
  let target = trimLinkWrappers(targetRaw).core.trim().replace(/^\/(?=[A-Za-z]:[\\/])/u, '')
  if (target.includes('%') && !URL_SCHEME_REGEX.test(target)) {
    try { target = decodeURIComponent(target) } catch { /* A literal percent is valid in filenames. */ }
  }
  if (!target) return null
  return { label, target }
}

function toLocalThreadUrl(value: string): string | null {
  const match = value.trim().match(LOCAL_THREAD_URL_REGEX)
  if (!match) return null
  if (typeof window === 'undefined') return `/#/thread/${match[1]}`
  const basePath = window.location.pathname.replace(/\/?$/u, '/')
  return `${window.location.origin}${basePath}#/thread/${match[1]}`
}

export function headingTag(level: number): string {
  return `h${String(Math.min(6, Math.max(1, Math.trunc(level))))}`
}

export function headingClass(level: number): string {
  switch (Math.min(6, Math.max(1, Math.trunc(level)))) {
    case 1: return 'message-heading-h1'
    case 2: return 'message-heading-h2'
    case 3: return 'message-heading-h3'
    case 4: return 'message-heading-h4'
    case 5: return 'message-heading-h5'
    default: return 'message-heading-h6'
  }
}

export function toBrowseUrl(pathValue: string, cwd: string): string {
  const normalized = pathValue.trim()
  if (!normalized) return '#'
  const parsed = parseFileReference(normalized)
  const candidatePath = parsed?.path ?? normalized
  const resolved = resolveRelativePath(candidatePath, cwd)

  if (resolved.startsWith('/') || WINDOWS_ABS_REGEX.test(resolved)) {
    const normalizedResolved = resolved.startsWith('/') ? resolved : `/${resolved}`
    return `/codex-local-browse${normalizedResolved.split('/').map(encodeURIComponent).join('/')}`
  }

  return '#'
}

function applyDelimitedMarkersAcrossTextSegments(
  segments: InlineSegment[],
  marker: string,
  kind: Extract<InlineSegment['kind'], 'bold' | 'italic' | 'strikethrough'>,
): InlineSegment[] {
  let hasMarker = false
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.kind === 'text' && seg.value.includes(marker)) {
      hasMarker = true
      break
    }
  }
  if (!hasMarker) return segments

  const output: InlineSegment[] = []
  let isOpen = false
  let buffer = ''

  const pushText = (value: string): void => {
    if (!value) return
    output.push({ kind: 'text', value })
  }

  for (const segment of segments) {
    if (segment.kind !== 'text') {
      if (isOpen) {
        pushText(`${marker}${buffer}`)
        isOpen = false
        buffer = ''
      }
      output.push(segment)
      continue
    }

    let remaining = segment.value
    while (remaining.length > 0) {
      const markerIndex = remaining.indexOf(marker)
      if (markerIndex < 0) {
        if (isOpen) buffer += remaining
        else pushText(remaining)
        break
      }

      const before = remaining.slice(0, markerIndex)
      if (isOpen) buffer += before
      else pushText(before)

      remaining = remaining.slice(markerIndex + marker.length)
      if (isOpen) {
        const content = buffer
        if (
          content.length > 0
          && content.trim().length > 0
          && !LEADING_SINGLE_WS_REGEX.test(content)
          && !TRAILING_SINGLE_WS_REGEX.test(content)
        ) {
          output.push({ kind, value: content })
        } else {
          pushText(`${marker}${content}${marker}`)
        }
        buffer = ''
        isOpen = false
      } else {
        isOpen = true
      }
    }
  }

  if (isOpen) {
    pushText(`${marker}${buffer}`)
  }

  return output
}

function applyInlineMarkdownMarkers(segments: InlineSegment[]): InlineSegment[] {
  let next = applyDelimitedMarkersAcrossTextSegments(segments, '**', 'bold')
  next = applyDelimitedMarkersAcrossTextSegments(next, '~~', 'strikethrough')
  next = applyDelimitedMarkersAcrossTextSegments(next, '*', 'italic')
  return next
}

function mightContainPlainLink(text: string): boolean {
  return /[A-Za-z]:[\\/]/u.test(text) || text.includes('://') || text.includes('"') || text.includes('\'') || text.includes('`')
}

function splitPlainTextByLinks(
  text: string,
  options: { applyMarkdownMarkers?: boolean } = {},
): InlineSegment[] {
  if (!mightContainPlainLink(text)) {
    const base: InlineSegment[] = text ? [{ kind: 'text', value: text }] : []
    return options.applyMarkdownMarkers === false ? base : applyInlineMarkdownMarkers(base)
  }

  const segments: InlineSegment[] = []
  let cursor = 0
  PLAIN_LINK_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = PLAIN_LINK_PATTERN.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    let token = match[0]
    let trailingPunctuation = ''
    while (TRAILING_PUNCT_REGEX.test(token)) {
      trailingPunctuation = token.slice(-1) + trailingPunctuation
      token = token.slice(0, -1)
    }

    const asteriskWrapper = readAsteriskLinkWrapper(text, start, end, cursor, token)
    const segmentStart = asteriskWrapper?.segmentStart ?? start
    const segmentEnd = asteriskWrapper?.segmentEnd ?? end

    if (segmentStart > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, segmentStart) })
    }

    if (asteriskWrapper?.tokenEndTrim) {
      token = token.slice(0, -asteriskWrapper.tokenEndTrim)
    }
    const wrapped = trimLinkWrappers(token)
    token = wrapped.core
    const leading = wrapped.leading.replace(/[\x60"']/gu, '')
    const trailing = wrapped.trailing.replace(/[\x60"']/gu, '') + trailingPunctuation

    if (leading) {
      segments.push({ kind: 'text', value: leading })
    }

    const localThreadUrl = toLocalThreadUrl(token)

    if (localThreadUrl) {
      segments.push({ kind: 'url', value: localThreadUrl, href: localThreadUrl })
      if (trailing) segments.push({ kind: 'text', value: trailing })
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      segments.push({ kind: 'bold', value: token.slice(2, -2) })
      if (trailing) segments.push({ kind: 'text', value: trailing })
    } else if (HTTP_URL_PREFIX_REGEX.test(token)) {
      segments.push({ kind: 'url', value: token, href: token })
      if (trailing) segments.push({ kind: 'text', value: trailing })
    } else {
      const ref = parseFileReference(token)
      if (ref) {
        segments.push(fileSegment(token, ref))
        if (trailing) segments.push({ kind: 'text', value: trailing })
      } else {
        segments.push({ kind: 'text', value: match[0] })
      }
    }

    cursor = segmentEnd
  }

  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) })
  }

  return options.applyMarkdownMarkers === false ? segments : applyInlineMarkdownMarkers(segments)
}

function findNextMarkdownLink(
  source: string,
  fromIndex: number,
): { start: number; end: number; token: string } | null {
  let linkStart = source.indexOf('[', fromIndex)
  while (linkStart >= 0) {
    const labelEnd = source.indexOf(']', linkStart + 1)
    if (labelEnd < 0) return null
    if (source[labelEnd + 1] !== '(') {
      linkStart = source.indexOf('[', linkStart + 1)
      continue
    }

    let depth = 1
    let index = labelEnd + 2
    while (index < source.length) {
      const char = source[index]
      if (char === '\n') break
      if (char === '(') depth += 1
      if (char === ')') {
        depth -= 1
        if (depth === 0) {
          const token = source.slice(linkStart, index + 1)
          if (parseMarkdownLinkToken(token)) {
            return { start: linkStart, end: index + 1, token }
          }
          break
        }
      }
      index += 1
    }

    linkStart = source.indexOf('[', linkStart + 1)
  }
  return null
}

function splitTextByFileUrls(
  text: string,
  options: { applyMarkdownMarkers?: boolean } = {},
): InlineSegment[] {
  if (!text.includes('](')) {
    return splitPlainTextByLinks(text, options)
  }

  const segments: InlineSegment[] = []
  let cursor = 0
  let scanFrom = 0

  while (scanFrom < text.length) {
    const match = findNextMarkdownLink(text, scanFrom)
    if (!match) break
    const { start, end, token } = match
    const asteriskWrapper = readAsteriskLinkWrapper(text, start, end, cursor, token)
    const segmentStart = asteriskWrapper?.segmentStart ?? start
    const segmentEnd = asteriskWrapper?.segmentEnd ?? end

    if (segmentStart > cursor) {
      segments.push(...splitPlainTextByLinks(text.slice(cursor, segmentStart), options))
    }

    const markdownToken = parseMarkdownLinkToken(token)
    if (!markdownToken) {
      segments.push(...splitPlainTextByLinks(text.slice(segmentStart, segmentEnd), options))
      cursor = segmentEnd
      scanFrom = segmentEnd
      continue
    }
    const label = markdownToken.label
    const target = markdownToken.target
    const localThreadUrl = toLocalThreadUrl(target)

    if (localThreadUrl) {
      segments.push({ kind: 'url', value: label || localThreadUrl, href: localThreadUrl })
    } else if (HTTP_URL_PREFIX_REGEX.test(target)) {
      segments.push({ kind: 'url', value: label || target, href: target })
    } else {
      const ref = parseFileReference(target)
      if (ref) {
        segments.push(fileSegment(target, ref))
      } else {
        segments.push({ kind: 'text', value: token })
      }
    }

    cursor = segmentEnd
    scanFrom = segmentEnd
  }

  if (cursor < text.length) {
    segments.push(...splitPlainTextByLinks(text.slice(cursor), options))
  }

  return segments
}

function parseCodeAwareTextSegments(value: string): InlineSegment[] {
  if (!value.includes('`')) return splitPlainTextByLinks(value)

  const segments: InlineSegment[] = []
  let cursor = 0
  let textStart = 0

  while (cursor < value.length) {
    if (value[cursor] !== '`') {
      cursor += 1
      continue
    }

    let openLength = 1
    while (cursor + openLength < value.length && value[cursor + openLength] === '`') {
      openLength += 1
    }
    const delimiter = '`'.repeat(openLength)

    let searchFrom = cursor + openLength
    let closingStart = -1
    while (searchFrom < value.length) {
      const candidate = value.indexOf(delimiter, searchFrom)
      if (candidate < 0) break

      const hasBacktickBefore = candidate > 0 && value[candidate - 1] === '`'
      const hasBacktickAfter = candidate + openLength < value.length && value[candidate + openLength] === '`'
      const hasNewLineInside = value.slice(cursor + openLength, candidate).includes('\n')

      if (!hasBacktickBefore && !hasBacktickAfter && !hasNewLineInside) {
        closingStart = candidate
        break
      }
      searchFrom = candidate + 1
    }

    if (closingStart < 0) {
      cursor += openLength
      continue
    }

    if (cursor > textStart) {
      segments.push(...splitPlainTextByLinks(value.slice(textStart, cursor)))
    }

    const token = value.slice(cursor + openLength, closingStart)
    if (token.length > 0) {
      const markdownLink = parseMarkdownLinkToken(token)
      if (markdownLink) {
        const localThreadUrl = toLocalThreadUrl(markdownLink.target)
        if (localThreadUrl) {
          segments.push({ kind: 'url', value: markdownLink.label || localThreadUrl, href: localThreadUrl })
        } else if (HTTP_URL_PREFIX_REGEX.test(markdownLink.target)) {
          segments.push({ kind: 'url', value: markdownLink.label || markdownLink.target, href: markdownLink.target })
        } else {
          const markdownFileReference = parseFileReference(markdownLink.target)
          if (markdownFileReference) {
            segments.push(fileSegment(markdownLink.target, markdownFileReference))
          } else {
            segments.push({ kind: 'code', value: token })
          }
        }
      } else {
        const localThreadUrl = toLocalThreadUrl(token)
        if (localThreadUrl) {
          segments.push({ kind: 'url', value: localThreadUrl, href: localThreadUrl })
        } else if (HTTP_URL_EXACT_REGEX.test(token)) {
          segments.push({ kind: 'url', value: token, href: token })
        } else {
          const fileReference = parseFileReference(token)
          if (fileReference) {
            segments.push(fileSegment(token, fileReference))
          } else {
            segments.push({ kind: 'code', value: token })
          }
        }
      }
    } else {
      segments.push({ kind: 'text', value: `${delimiter}${delimiter}` })
    }

    cursor = closingStart + openLength
    textStart = cursor
  }

  if (textStart < value.length) {
    segments.push(...splitPlainTextByLinks(value.slice(textStart)))
  }

  return segments
}

function parseInlineSegmentsUncached(text: string): InlineSegment[] {
  if (text.includes(':codex-file-citation{')) {
    const segments: InlineSegment[] = []
    let cursor = 0
    for (const match of text.matchAll(/:{1,2}codex-file-citation\{((?:[^"{}\n]|"(?:[^"\\\n]|\\.)*")*)\}/gu)) {
      const path = /(?:^|\s)path="((?:[^"\\]|\\.)*)"/u.exec(match[1]!)?.[1]?.replace(/\\\\/gu, '\\')
      const ref = path && parseFileReference(path)
      if (!ref) continue
      segments.push(...parseInlineSegmentsUncached(text.slice(cursor, match.index)), fileSegment(path, ref))
      cursor = match.index + match[0].length
    }
    if (cursor) return [...segments, ...parseInlineSegmentsUncached(text.slice(cursor))]
  }
  const hasInlineCodeMarker = text.includes('`')
  const linkFirstSegments = splitTextByFileUrls(text, {
    applyMarkdownMarkers: !hasInlineCodeMarker,
  })
  if (!hasInlineCodeMarker) return linkFirstSegments
  if (!linkFirstSegments.some((segment) => segment.kind === 'text' && segment.value.includes('`'))) {
    return applyInlineMarkdownMarkers(linkFirstSegments)
  }

  return linkFirstSegments.flatMap((segment) => (
    segment.kind === 'text' ? parseCodeAwareTextSegments(segment.value) : [segment]
  ))
}

export function getInlineSegments(text: string, state: MarkdownRenderState): InlineSegment[] {
  const cached = state.inlineSegmentCache.get(text)
  if (cached) {
    state.inlineSegmentCache.delete(text)
    state.inlineSegmentCache.set(text, cached)
    return cached
  }
  return setBoundedCacheEntry(state.inlineSegmentCache, text, parseInlineSegmentsUncached(text), INLINE_SEGMENT_CACHE_LIMIT)
}

export function toRenderableImageUrl(value: string): string {
  const normalized = value.trim()
  if (!normalized) return ''
  if (
    normalized.startsWith('data:')
    || normalized.startsWith('blob:')
    || normalized.startsWith('http://')
    || normalized.startsWith('https://')
    || normalized.startsWith('/codex-local-image?')
  ) {
    return normalized
  }

  if (normalized.startsWith('file://') || normalized.startsWith('/') || WINDOWS_ABS_REGEX.test(normalized)) {
    return `/codex-local-image?path=${encodeURIComponent(normalized)}`
  }

  return normalized
}

function normalizeMarkdownText(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n/gu, '\n') : text
}

function leadingIndentWidth(line: string): number {
  const leadingWhitespace = line.match(LEADING_WS_REGEX)?.[0] ?? ''
  return leadingWhitespace.includes('\t')
    ? leadingWhitespace.replace(/\t/gu, '    ').length
    : leadingWhitespace.length
}

function stripIndentedContent(line: string, baseIndent: number): string {
  if (baseIndent <= 0) return line.trimStart()

  let index = 0
  let width = 0
  while (index < line.length && width < baseIndent) {
    const character = line[index]
    width += character === '\t' ? 4 : 1
    index += 1
  }

  return line.slice(index)
}

function isBlankMarkdownLine(line: string): boolean {
  return line.trim().length === 0
}

function readHeading(line: string): { level: number; value: string } | null {
  if (!line.includes('#')) return null
  const match = line.match(HEADING_REGEX)
  if (!match) return null
  return {
    level: match[1]!.length,
    value: match[2]!.trim(),
  }
}

function readBlockquoteLine(line: string): string | null {
  if (!line.includes('>')) return null
  const match = line.match(BLOCKQUOTE_REGEX)
  if (!match) return null
  return match[1] ?? ''
}

function readUnorderedListItem(line: string): string | null {
  const match = line.match(UNORDERED_ITEM_REGEX)
  return match?.[1]?.trim() ?? null
}

function readUnorderedListItemMatch(line: string): { indent: number; text: string } | null {
  const match = line.match(UNORDERED_ITEM_MATCH_REGEX)
  if (!match) return null
  return {
    indent: leadingIndentWidth(match[1] ?? ''),
    text: match[2]?.trim() ?? '',
  }
}

function readTaskListItem(line: string): TaskListItem | null {
  if (!line.includes('[')) return null
  const match = line.match(TASK_ITEM_REGEX)
  if (!match) return null
  return {
    checked: (match[1] ?? ' ').toLowerCase() === 'x',
    text: match[2]?.trim() ?? '',
  }
}

function readTaskListItemMatch(line: string): { indent: number; item: TaskListItem } | null {
  if (!line.includes('[')) return null
  const match = line.match(TASK_ITEM_MATCH_REGEX)
  if (!match) return null
  return {
    indent: leadingIndentWidth(match[1] ?? ''),
    item: {
      checked: (match[2] ?? ' ').toLowerCase() === 'x',
      text: match[3]?.trim() ?? '',
    },
  }
}

function readOrderedListItemData(line: string): { indent: number; text: string; start: number } | null {
  const match = line.match(ORDERED_ITEM_MATCH_REGEX)
  if (!match) return null
  return {
    indent: leadingIndentWidth(match[1] ?? ''),
    start: Number.parseInt(match[2] ?? '1', 10) || 1,
    text: match[3]?.trim() ?? '',
  }
}

function readOrderedListItem(line: string): string | null {
  return readOrderedListItemData(line)?.text ?? null
}

function isThematicBreakLine(line: string): boolean {
  return THEMATIC_BREAK_REGEX.test(line.trim())
}

function readFenceStart(line: string): { marker: string; language: string } | null {
  if (!line.includes('```') && !line.includes('~~~')) return null
  const match = line.match(FENCE_START_REGEX)
  if (!match) return null
  return {
    marker: match[1]!,
    language: (match[2] ?? '').trim(),
  }
}

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return null

  let content = trimmed
  if (content.startsWith('|')) content = content.slice(1)
  if (content.endsWith('|')) content = content.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let codeFenceLength = 0

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]

    if (character === '\\' && content[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }

    if (character === '`') {
      let runLength = 1
      while (content[index + runLength] === '`') runLength += 1
      current += content.slice(index, index + runLength)
      if (codeFenceLength === 0) codeFenceLength = runLength
      else if (codeFenceLength === runLength) codeFenceLength = 0
      index += runLength - 1
      continue
    }

    if (character === '|' && codeFenceLength === 0) {
      cells.push(current.trim())
      current = ''
      continue
    }

    current += character
  }

  cells.push(current.trim())
  return cells.some((cell) => cell.length > 0) ? cells : null
}

function readTableAlignmentRow(line: string): TableAlignment[] | null {
  const cells = splitMarkdownTableRow(line)
  if (!cells || cells.length === 0) return null

  const alignments = cells.map((cell) => {
    const trimmed = cell.replace(/\s+/gu, '')
    if (!TABLE_ALIGNMENT_REGEX.test(trimmed)) return null
    const startsWithColon = trimmed.startsWith(':')
    const endsWithColon = trimmed.endsWith(':')
    if (startsWithColon && endsWithColon) return 'center'
    if (endsWithColon) return 'right'
    if (startsWithColon) return 'left'
    return null
  })

  return alignments.every((alignment, index) => alignment !== null || /^-+$/u.test(cells[index]!.replace(/\s+/gu, '')))
    ? alignments
    : null
}

function normalizeTableCells(cells: string[], width: number): string[] {
  if (cells.length === width) return cells
  if (cells.length > width) return cells.slice(0, width)
  return [...cells, ...Array.from({ length: width - cells.length }, () => '')]
}

function readTableBlock(lines: string[], startIndex: number): Extract<MessageBlock, { kind: 'table' }> | null {
  if (startIndex + 1 >= lines.length) return null

  const headerLine = lines[startIndex]!
  if (!headerLine.includes('|')) return null
  const separatorLine = lines[startIndex + 1]!
  const headers = splitMarkdownTableRow(headerLine)
  const alignments = readTableAlignmentRow(separatorLine)
  if (!headers || !alignments || headers.length !== alignments.length) return null

  const trimmedHeader = headerLine.trim()
  if (!trimmedHeader.startsWith('|') && (trimmedHeader.match(/\|/gu)?.length ?? 0) < 2) return null

  const width = headers.length
  const rows: string[][] = []
  let index = startIndex + 2
  while (index < lines.length) {
    if (isBlankMarkdownLine(lines[index]!)) break
    const row = splitMarkdownTableRow(lines[index]!)
    if (!row) break
    rows.push(normalizeTableCells(row, width))
    index += 1
  }

  return {
    kind: 'table',
    headers: normalizeTableCells(headers, width),
    rows,
    alignments,
  }
}

function isParagraphBreakingLine(line: string): boolean {
  return (
    isBlankMarkdownLine(line)
    || readFenceStart(line) !== null
    || isThematicBreakLine(line)
    || readHeading(line) !== null
    || readBlockquoteLine(line) !== null
    || readTaskListItem(line) !== null
    || readUnorderedListItem(line) !== null
    || readOrderedListItem(line) !== null
  )
}

function readListParagraph(
  lines: string[],
  startIndex: number,
  baseIndent = -1,
): { value: string; nextIndex: number } | null {
  const paragraphLines: string[] = []
  let index = startIndex

  while (index < lines.length) {
    if (isParagraphBreakingLine(lines[index]!)) break
    if (baseIndent >= 0 && leadingIndentWidth(lines[index]!) <= baseIndent) break

    paragraphLines.push(baseIndent >= 0 ? stripIndentedContent(lines[index]!, baseIndent + 1) : lines[index]!)
    index += 1
  }

  const value = paragraphLines.join('\n').trim()
  return value ? { value, nextIndex: index } : null
}

function findNextNonBlankLineIndex(lines: string[], startIndex: number): number {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (!isBlankMarkdownLine(lines[index]!)) return index
  }
  return -1
}

function readNestedListBlocks(
  lines: string[],
  startIndex: number,
  parentIndent: number,
  stopAtItem: ((line: string) => { indent: number; text: string } | null) | null = null,
  allowLooseChildLists = false,
): { blocks: MessageBlock[]; nextIndex: number } | null {
  const nestedLines: string[] = []
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index]!
    if (isBlankMarkdownLine(line)) {
      const nextNonBlankIndex = findNextNonBlankLineIndex(lines, index + 1)
      if (nextNonBlankIndex === -1) {
        nestedLines.push('')
        index = lines.length
        break
      }
      const nextStopItem = stopAtItem?.(lines[nextNonBlankIndex]!)
      if (nextStopItem && nextStopItem.indent === parentIndent) break
      if (leadingIndentWidth(lines[nextNonBlankIndex]!) <= parentIndent) break
      nestedLines.push('')
      index += 1
      continue
    }

    const stopItem = stopAtItem?.(line)
    if (stopItem && stopItem.indent === parentIndent) break

    const lineIndent = leadingIndentWidth(line)
    const isLooseChildList = allowLooseChildLists && (
      readTaskListItem(line) !== null
      || readUnorderedListItem(line) !== null
    )
    if (lineIndent <= parentIndent && !isLooseChildList) break

    nestedLines.push(
      lineIndent > parentIndent
        ? stripIndentedContent(line, parentIndent + 1)
        : line.trimStart(),
    )
    index += 1
  }

  while (nestedLines.length > 0 && isBlankMarkdownLine(nestedLines[0]!)) nestedLines.shift()
  while (nestedLines.length > 0 && isBlankMarkdownLine(nestedLines[nestedLines.length - 1]!)) nestedLines.pop()

  if (nestedLines.length === 0) return null

  return {
    blocks: parseTextBlocks(nestedLines.join('\n')),
    nextIndex: index,
  }
}

function readListItems(
  lines: string[],
  startIndex: number,
  readItem: (line: string) => { indent: number; text: string } | null,
  allowLooseChildLists = false,
): { items: ListItem[]; nextIndex: number } | null {
  const items: ListItem[] = []
  let index = startIndex
  const firstItem = readItem(lines[startIndex]!)
  if (!firstItem) return null
  const baseIndent = firstItem.indent

  while (index < lines.length) {
    const itemValue = readItem(lines[index]!)
    if (itemValue === null || itemValue.indent !== baseIndent) break

    const paragraphs = [itemValue.text]
    const children: MessageBlock[] = []
    index += 1

    while (index < lines.length) {
      if (isBlankMarkdownLine(lines[index]!)) {
        const nextNonBlankIndex = findNextNonBlankLineIndex(lines, index + 1)
        if (nextNonBlankIndex === -1) {
          index = lines.length
          break
        }
        const nextSameLevelItem = readItem(lines[nextNonBlankIndex]!)
        if (nextSameLevelItem && nextSameLevelItem.indent === baseIndent) {
          index = nextNonBlankIndex
          break
        }
        if (leadingIndentWidth(lines[nextNonBlankIndex]!) <= baseIndent) {
          index = nextNonBlankIndex
          break
        }
        index += 1
        continue
      }

      const nextSameLevelItem = readItem(lines[index]!)
      if (nextSameLevelItem && nextSameLevelItem.indent === baseIndent) break

      const hasIndentedChildren = leadingIndentWidth(lines[index]!) > baseIndent
      const hasLooseChildList = allowLooseChildLists && (
        readTaskListItem(lines[index]!) !== null
        || readUnorderedListItem(lines[index]!) !== null
      )
      if (hasIndentedChildren || hasLooseChildList) {
        const nestedBlocks = readNestedListBlocks(lines, index, baseIndent, readItem, allowLooseChildLists)
        if (nestedBlocks) {
          children.push(...nestedBlocks.blocks)
          index = nestedBlocks.nextIndex
          continue
        }
      }

      if (leadingIndentWidth(lines[index]!) <= baseIndent) break

      const continuation = readListParagraph(lines, index, baseIndent)
      if (!continuation) break
      paragraphs.push(continuation.value)
      index = continuation.nextIndex
    }

    items.push(children.length > 0 ? { paragraphs, children } : { paragraphs })
  }

  return items.length > 0 ? { items, nextIndex: index } : null
}

function parseTextBlocks(text: string): MessageBlock[] {
  const normalizedText = normalizeMarkdownText(text)
  const lines = normalizedText.split('\n')
  const blocks: MessageBlock[] = []
  let index = 0

  while (index < lines.length) {
    const currentLine = lines[index]!
    if (isBlankMarkdownLine(currentLine)) {
      index += 1
      continue
    }

    const fence = readFenceStart(currentLine)
    if (fence) {
      index += 1
      const codeLines: string[] = []
      while (index < lines.length) {
        if (lines[index]!.trim() === fence.marker) {
          index += 1
          break
        }
        codeLines.push(lines[index]!)
        index += 1
      }
      blocks.push({ kind: 'codeBlock', language: fence.language, value: codeLines.join('\n') })
      continue
    }

    if (isThematicBreakLine(currentLine)) {
      blocks.push({ kind: 'thematicBreak' })
      index += 1
      continue
    }

    const heading = readHeading(currentLine)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading.level, value: heading.value })
      index += 1
      continue
    }

    const quoteLine = readBlockquoteLine(currentLine)
    if (quoteLine !== null) {
      const quoteLines: string[] = []
      while (index < lines.length) {
        const nextQuoteLine = readBlockquoteLine(lines[index]!)
        if (nextQuoteLine === null) break
        quoteLines.push(nextQuoteLine)
        index += 1
      }
      blocks.push({ kind: 'blockquote', value: quoteLines.join('\n').trim() })
      continue
    }

    const table = readTableBlock(lines, index)
    if (table) {
      blocks.push(table)
      index += 2 + table.rows.length
      continue
    }

    const taskItem = readTaskListItem(currentLine)
    if (taskItem !== null) {
      const items: TaskListItem[] = []
      const baseIndent = readTaskListItemMatch(currentLine)?.indent ?? 0
      while (index < lines.length) {
        const nextItem = readTaskListItemMatch(lines[index]!)
        if (nextItem === null || nextItem.indent !== baseIndent) break
        items.push(nextItem.item)
        index += 1
      }
      if (items.length > 0) {
        blocks.push({ kind: 'taskList', items })
        continue
      }
    }

    const unorderedItem = readUnorderedListItem(currentLine)
    if (unorderedItem !== null) {
      const parsedList = readListItems(lines, index, readUnorderedListItemMatch)
      if (parsedList) {
        blocks.push({ kind: 'unorderedList', items: parsedList.items })
        index = parsedList.nextIndex
        continue
      }
      if (unorderedItem.length > 0) {
        blocks.push({ kind: 'unorderedList', items: [{ paragraphs: [unorderedItem] }] })
        index += 1
        continue
      }
    }

    const orderedItem = readOrderedListItem(currentLine)
    if (orderedItem !== null) {
      const orderedItemMatch = readOrderedListItemData(currentLine)
      const parsedList = readListItems(lines, index, readOrderedListItemData, true)
      if (parsedList) {
        blocks.push({
          kind: 'orderedList',
          items: parsedList.items,
          start: orderedItemMatch?.start ?? 1,
        })
        index = parsedList.nextIndex
        continue
      }
      if (orderedItem.length > 0) {
        blocks.push({
          kind: 'orderedList',
          items: [{ paragraphs: [orderedItem] }],
          start: orderedItemMatch?.start ?? 1,
        })
        index += 1
        continue
      }
    }

    const paragraphLines: string[] = []
    while (index < lines.length) {
      const pLine = lines[index]!
      if (isBlankMarkdownLine(pLine)) break
      if (
        readFenceStart(pLine)
        || isThematicBreakLine(pLine)
        || readHeading(pLine)
        || readTableBlock(lines, index)
        || readBlockquoteLine(pLine) !== null
        || readTaskListItem(pLine) !== null
        || readUnorderedListItem(pLine) !== null
        || readOrderedListItem(pLine) !== null
      ) {
        break
      }
      paragraphLines.push(pLine)
      index += 1
    }

    const value = paragraphLines.join('\n').trim()
    if (value) {
      blocks.push({ kind: 'paragraph', value })
    }
  }

  return blocks
}

function parseNonCodeMessageBlocks(text: string): MessageBlock[] {
  if (!text.includes('![') || !text.includes('](')) {
    return parseTextBlocks(text)
  }

  const blocks: MessageBlock[] = []
  let cursor = 0
  IMAGE_BLOCK_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = IMAGE_BLOCK_PATTERN.exec(text)) !== null) {
    const [fullMatch, altRaw, urlRaw] = match
    const start = match.index
    const end = start + fullMatch.length
    const imageUrl = toRenderableImageUrl((urlRaw ?? '').trim())
    if (!imageUrl) continue

    if (start > cursor) {
      blocks.push(...parseTextBlocks(text.slice(cursor, start)))
    }

    blocks.push({ kind: 'image', url: imageUrl, alt: (altRaw ?? '').trim(), markdown: fullMatch })
    cursor = end
  }

  if (cursor < text.length) {
    blocks.push(...parseTextBlocks(text.slice(cursor)))
  }

  return blocks
}

export function parseMessageBlocks(text: string): MessageBlock[] {
  const normalizedText = normalizeMarkdownText(text)
  if (!normalizedText.includes('```') && !normalizedText.includes('~~~')) {
    const blocks = parseNonCodeMessageBlocks(normalizedText)
    return blocks.length > 0 ? blocks : [{ kind: 'paragraph', value: text }]
  }

  const lines = normalizedText.split('\n')
  const blocks: MessageBlock[] = []
  let index = 0
  let chunkStart = 0

  const flushChunk = (endExclusive: number): void => {
    if (endExclusive <= chunkStart) return
    const chunk = lines.slice(chunkStart, endExclusive).join('\n')
    blocks.push(...parseNonCodeMessageBlocks(chunk))
  }

  while (index < lines.length) {
    const fence = readFenceStart(lines[index]!)
    if (!fence) {
      index += 1
      continue
    }

    flushChunk(index)

    index += 1
    const codeLines: string[] = []
    while (index < lines.length) {
      if (lines[index]!.trim() === fence.marker) {
        index += 1
        break
      }
      codeLines.push(lines[index]!)
      index += 1
    }

    blocks.push({
      kind: 'codeBlock',
      language: fence.language,
      value: codeLines.join('\n'),
    })
    chunkStart = index
  }

  flushChunk(lines.length)
  return blocks.length > 0 ? blocks : [{ kind: 'paragraph', value: text }]
}

export function getCachedMessageBlocks(
  messageId: string,
  text: string,
  cwd: string,
  state: MarkdownRenderState,
): MessageBlock[] {
  const cached = state.messageBlockCache.get(messageId)
  if (cached && cached.text === text && cached.cwd === cwd) {
    state.messageBlockCache.delete(messageId)
    state.messageBlockCache.set(messageId, cached)
    return cached.blocks
  }
  const blocks = parseMessageBlocks(text)
  return setBoundedCacheEntry(
    state.messageBlockCache,
    messageId,
    { text, cwd, blocks },
    MESSAGE_BLOCK_CACHE_LIMIT,
  ).blocks
}

function renderHighlightedCodeAsHtmlUncached(
  language: string,
  value: string,
  highlighter: HighlightJsLike | null,
): string {
  const normalizedLanguage = normalizeCodeLanguage(language)
  if (!normalizedLanguage || !highlighter) return escapeHtml(value)

  try {
    if (highlighter.getLanguage(normalizedLanguage)) {
      return highlighter.highlight(value, {
        language: normalizedLanguage,
        ignoreIllegals: true,
      }).value
    }
  } catch {
    // Fall back to plain escaped code when highlighting fails.
  }

  return escapeHtml(value)
}

export function renderCachedHighlightedCodeAsHtml(
  language: string,
  value: string,
  highlightVersion: number,
  highlighter: HighlightJsLike | null,
  state: MarkdownRenderState,
): string {
  const cacheKey = `${highlightVersion}\u0000${normalizeCodeLanguage(language)}\u0000${language}\u0000${value}`
  const cached = state.highlightHtmlCache.get(cacheKey)
  if (cached !== undefined) {
    state.highlightHtmlCache.delete(cacheKey)
    state.highlightHtmlCache.set(cacheKey, cached)
    return cached
  }
  return setBoundedCacheEntry(
    state.highlightHtmlCache,
    cacheKey,
    renderHighlightedCodeAsHtmlUncached(language, value, highlighter),
    HIGHLIGHT_HTML_CACHE_LIMIT,
  )
}

export function renderInlineSegmentsAsHtml(
  text: string,
  cwd: string,
  state: MarkdownRenderState,
): string {
  return getInlineSegments(text, state)
    .map((segment) => {
      if (segment.kind === 'text') return escapeHtml(segment.value)
      if (segment.kind === 'bold') return `<strong class="message-bold-text">${escapeHtml(segment.value)}</strong>`
      if (segment.kind === 'italic') return `<em class="message-italic-text">${escapeHtml(segment.value)}</em>`
      if (segment.kind === 'strikethrough') return `<s class="message-strikethrough-text">${escapeHtml(segment.value)}</s>`
      if (segment.kind === 'file') {
        const action = segment.downloadName ? 'download="' + escapeHtml(segment.downloadName) + '"' : 'target="_blank" rel="noopener noreferrer"'
        return `<a class="message-file-link" href="${escapeHtml(toBrowseUrl(segment.path, cwd))}" ${action}>${escapeHtml(segment.displayPath)}</a>`
      }
      if (segment.kind === 'url') {
        return `<a class="message-file-link" href="${escapeHtml(segment.href)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(segment.href)}">${escapeHtml(segment.value)}</a>`
      }
      return `<code class="message-inline-code">${escapeHtml(segment.value)}</code>`
    })
    .join('')
}

function tableCellAlignmentStyle(alignment: TableAlignment): string {
  return alignment ? ` style="text-align:${alignment}"` : ''
}

export function renderListItemContentAsHtml(
  item: ListItem,
  options: {
    cwd: string
    highlightVersion: number
    highlighter: HighlightJsLike | null
    state: MarkdownRenderState
  },
): string {
  const paragraphsHtml = item.paragraphs
    .map((p) => `<div class="message-list-item-text message-list-item-paragraph">${renderInlineSegmentsAsHtml(p, options.cwd, options.state)}</div>`)
    .join('')
  const childrenHtml = item.children
    ?.map((child) => renderMessageBlockAsHtml(child, options.cwd, options.highlightVersion, options.highlighter, options.state))
    .join('') ?? ''
  return paragraphsHtml + childrenHtml
}

function renderMessageBlockAsHtml(
  block: MessageBlock,
  cwd: string,
  highlightVersion: number,
  highlighter: HighlightJsLike | null,
  state: MarkdownRenderState,
): string {
  if (block.kind === 'paragraph') {
    return `<p class="message-text">${renderInlineSegmentsAsHtml(block.value, cwd, state)}</p>`
  }
  if (block.kind === 'heading') {
    const level = Math.min(6, Math.max(1, Math.trunc(block.level)))
    return `<${headingTag(level)} class="message-heading ${headingClass(level)}">${renderInlineSegmentsAsHtml(block.value, cwd, state)}</${headingTag(level)}>`
  }
  if (block.kind === 'blockquote') {
    return `<blockquote class="message-blockquote">${renderInlineSegmentsAsHtml(block.value, cwd, state)}</blockquote>`
  }
  if (block.kind === 'unorderedList') {
    const items = block.items
      .map((item) => {
        const paragraphsHtml = item.paragraphs
          .map((p) => `<div class="message-list-item-text message-list-item-paragraph">${renderInlineSegmentsAsHtml(p, cwd, state)}</div>`)
          .join('')
        const childrenHtml = item.children?.map((child) => renderMessageBlockAsHtml(child, cwd, highlightVersion, highlighter, state)).join('') ?? ''
        return `<li class="message-list-item"><div class="message-list-item-content">${paragraphsHtml}${childrenHtml}</div></li>`
      })
      .join('')
    return `<ul class="message-list message-list-unordered">${items}</ul>`
  }
  if (block.kind === 'taskList') {
    const items = block.items
      .map((item) => (
        `<li class="message-task-item">`
        + `<span class="message-task-checkbox" data-checked="${item.checked ? 'true' : 'false'}">${item.checked ? '☑' : '☐'}</span>`
        + `<div class="message-list-item-text">${renderInlineSegmentsAsHtml(item.text, cwd, state)}</div>`
        + `</li>`
      ))
      .join('')
    return `<ul class="message-list message-task-list">${items}</ul>`
  }
  if (block.kind === 'orderedList') {
    const items = block.items
      .map((item) => {
        const paragraphsHtml = item.paragraphs
          .map((p) => `<div class="message-list-item-text message-list-item-paragraph">${renderInlineSegmentsAsHtml(p, cwd, state)}</div>`)
          .join('')
        const childrenHtml = item.children?.map((child) => renderMessageBlockAsHtml(child, cwd, highlightVersion, highlighter, state)).join('') ?? ''
        return `<li class="message-list-item"><div class="message-list-item-content">${paragraphsHtml}${childrenHtml}</div></li>`
      })
      .join('')
    return `<ol class="message-list message-list-ordered" start="${block.start}">${items}</ol>`
  }
  if (block.kind === 'table') {
    const headerCells = block.headers
      .map((cell, index) => `<th class="message-table-head-cell"${tableCellAlignmentStyle(block.alignments[index] ?? null)}>${renderInlineSegmentsAsHtml(cell, cwd, state)}</th>`)
      .join('')
    const rows = block.rows
      .map((row) => (
        `<tr class="message-table-body-row">`
        + row.map((cell, index) => `<td class="message-table-cell"${tableCellAlignmentStyle(block.alignments[index] ?? null)}>${renderInlineSegmentsAsHtml(cell, cwd, state)}</td>`).join('')
        + `</tr>`
      ))
      .join('')
    const body = rows ? `<tbody>${rows}</tbody>` : ''
    return `<div class="message-table-wrap"><table class="message-table"><thead><tr>${headerCells}</tr></thead>${body}</table></div>`
  }
  if (block.kind === 'codeBlock') {
    if (isMermaidLanguage(block.language)) return `<div class="message-mermaid-host"><pre>${escapeHtml(block.value)}</pre></div>`
    const language = block.language
      ? `<div class="message-code-language">${escapeHtml(block.language)}</div>`
      : ''
    return `<div class="message-code-block">${language}<pre class="message-code-pre"><code class="hljs">${renderCachedHighlightedCodeAsHtml(block.language, block.value, highlightVersion, highlighter, state)}</code></pre></div>`
  }
  if (block.kind === 'thematicBreak') {
    return '<hr class="message-divider">'
  }
  return `<img class="message-image-preview message-markdown-image" src="${escapeHtml(block.url)}" alt="${escapeHtml(block.alt || 'Embedded message image')}" loading="lazy">`
}

export function renderMarkdownBlocksAsHtml(
  text: string,
  options: {
    cwd: string
    highlightVersion: number
    highlighter: HighlightJsLike | null
    state: MarkdownRenderState
  },
): string {
  const { cwd, highlightVersion, highlighter, state } = options
  const cacheKey = `${cwd}\u0000${highlightVersion}\u0000${text}`
  const cached = state.markdownHtmlCache.get(cacheKey)
  if (cached && cached.text === text && cached.cwd === cwd && cached.highlightVersion === highlightVersion) {
    state.markdownHtmlCache.delete(cacheKey)
    state.markdownHtmlCache.set(cacheKey, cached)
    return cached.html
  }
  const html = parseMessageBlocks(text)
    .map((block) => renderMessageBlockAsHtml(block, cwd, highlightVersion, highlighter, state))
    .join('')
  return setBoundedCacheEntry(
    state.markdownHtmlCache,
    cacheKey,
    { text, cwd, highlightVersion, html },
    MARKDOWN_HTML_CACHE_LIMIT,
  ).html
}
