import { stat, readFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { isAbsolute, join } from 'node:path'

export type SessionRecoveredFileChange = {
  path: string
  operation: 'add' | 'delete' | 'update'
  movedToPath: string | null
  diff: string
  addedLineCount: number
  removedLineCount: number
}

export type SessionRecoveredTurnFileChanges = {
  turnId: string
  turnIndex: number
  fileChanges: SessionRecoveredFileChange[]
}

export type SessionRecoveredSkillInput = {
  name: string
  path: string
}

export type SessionRecoveredCommand = {
  id: string
  type: 'commandExecution'
  command: string
  cwd: string | null
  status: 'completed' | 'failed'
  aggregatedOutput: string
  exitCode: number | null
  durationMs: number | null
}

export type SessionRecoveredFileChangeItem = {
  id: string
  type: 'fileChange'
  status: 'completed'
  changes: Record<string, unknown>[]
}

export type SessionItemSlot = {
  type: 'agentMessage' | 'commandExecution' | 'fileChange'
  command?: SessionRecoveredCommand
  fileChange?: SessionRecoveredFileChangeItem
}

export type CollectedTurnFileInfo = {
  patchInputs: { callId: string; input: string }[]
  commandFilePaths: string[]
}

type StatCacheEntry<T> = {
  size: number
  mtimeMs: number
  value: T
}

const SESSION_PARSE_CACHE_LIMIT = 64
const SESSION_RAW_CACHE_LIMIT = 8
const sessionRawTextCache = new Map<string, StatCacheEntry<string>>()
const sessionSkillInputCache = new Map<string, StatCacheEntry<Map<string, SessionRecoveredSkillInput[]>>>()
const sessionFilePatchCache = new Map<string, StatCacheEntry<Map<string, SessionRecoveredFileChange[]>>>()
const sessionItemOrderCache = new Map<string, StatCacheEntry<Map<string, SessionItemSlot[]>>>()

const SKILL_NAME_REGEX = /<name>\s*([\s\S]*?)\s*<\/name>/u
const SKILL_PATH_REGEX = /<path>\s*([\s\S]*?)\s*<\/path>/u
const DIFF_HUNK_HEADER_REGEX = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u
const EXEC_EXIT_CODE_REGEX = /^Process exited with code (\d+)/
const EXEC_WALL_TIME_REGEX = /^Wall time:\s+([\d.]+)\s+seconds/

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readNonEmptyString(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : ''
}

function getCachedEntry<T>(
  cache: Map<string, StatCacheEntry<T>>,
  key: string,
  size: number,
  mtimeMs: number,
): T | null {
  const cached = cache.get(key)
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs) {
    return null
  }
  cache.delete(key)
  cache.set(key, cached)
  return cached.value
}

function setCachedEntry<T>(
  cache: Map<string, StatCacheEntry<T>>,
  key: string,
  size: number,
  mtimeMs: number,
  value: T,
): void {
  if (cache.has(key)) {
    cache.delete(key)
  }
  cache.set(key, { size, mtimeMs, value })
  if (cache.size > SESSION_PARSE_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
}

/**
 * Iterate non-empty lines without materializing a full-file substring array.
 */
function forEachNonEmptyLine(raw: string, visitor: (line: string) => void): void {
  let start = 0
  const len = raw.length
  while (start <= len) {
    const nlIndex = raw.indexOf('\n', start)
    const end = nlIndex === -1 ? len : nlIndex
    const sliceEnd = end > start && raw.charCodeAt(end - 1) === 13 ? end - 1 : end
    if (sliceEnd > start) {
      const line = raw.slice(start, sliceEnd)
      if (line.trim().length > 0) {
        visitor(line)
      }
    }
    if (nlIndex === -1) break
    start = nlIndex + 1
  }
}

function parseSessionSkillText(value: string): SessionRecoveredSkillInput | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('<skill>')) return null
  const name = trimmed.match(SKILL_NAME_REGEX)?.[1]?.trim() ?? ''
  const path = trimmed.match(SKILL_PATH_REGEX)?.[1]?.trim() ?? ''
  if (!name || !path) return null
  return { name, path }
}

export function buildSessionSkillInputsByTurn(sessionLogRaw: string): Map<string, SessionRecoveredSkillInput[]> {
  let currentTurnId = ''
  const skillsByTurnId = new Map<string, SessionRecoveredSkillInput[]>()

  forEachNonEmptyLine(sessionLogRaw, (line) => {
    if (!line.includes('turn_context') && !line.includes('task_started') && !line.includes('skill')) {
      return
    }

    let row: Record<string, unknown> | null = null
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    if (row.type === 'turn_context') {
      const payloadRecord = asRecord(row.payload)
      currentTurnId = readNonEmptyString(payloadRecord?.turn_id) || currentTurnId
      return
    }
    if (row.type === 'event_msg') {
      const payloadRecord = asRecord(row.payload)
      if (payloadRecord?.type === 'task_started') {
        currentTurnId = readNonEmptyString(payloadRecord.turn_id) || currentTurnId
      }
      return
    }

    if (row.type !== 'response_item' || !currentTurnId) return
    const payloadRecord = asRecord(row.payload)
    if (payloadRecord?.type !== 'message' || payloadRecord.role !== 'user') return
    const content = Array.isArray(payloadRecord.content) ? payloadRecord.content : []

    for (const contentItem of content) {
      const contentRecord = asRecord(contentItem)
      if (contentRecord?.type !== 'input_text' || typeof contentRecord.text !== 'string') continue
      const skill = parseSessionSkillText(contentRecord.text)
      if (!skill) continue
      const existing = skillsByTurnId.get(currentTurnId) ?? []
      if (!existing.some((item) => item.path === skill.path)) {
        existing.push(skill)
        skillsByTurnId.set(currentTurnId, existing)
      }
    }
  })

  return skillsByTurnId
}

function setBoundedRawCacheEntry(
  key: string,
  size: number,
  mtimeMs: number,
  value: string,
): void {
  if (sessionRawTextCache.has(key)) {
    sessionRawTextCache.delete(key)
  }
  sessionRawTextCache.set(key, { size, mtimeMs, value })
  if (sessionRawTextCache.size > SESSION_RAW_CACHE_LIMIT) {
    const oldestKey = sessionRawTextCache.keys().next().value
    if (oldestKey !== undefined) sessionRawTextCache.delete(oldestKey)
  }
}

async function readCachedSessionText(
  sessionPath: string,
  currentStat: { size: number; mtimeMs: number },
): Promise<string> {
  const cached = getCachedEntry(sessionRawTextCache, sessionPath, currentStat.size, currentStat.mtimeMs)
  if (cached !== null) return cached
  const raw = await readFile(sessionPath, 'utf8')
  setBoundedRawCacheEntry(sessionPath, currentStat.size, currentStat.mtimeMs, raw)
  return raw
}

export async function readCachedSessionSkillInputsByTurn(
  sessionPath: string,
  sessionStat?: { size: number; mtimeMs: number },
): Promise<Map<string, SessionRecoveredSkillInput[]>> {
  const currentStat = sessionStat ?? await stat(sessionPath)
  const cached = getCachedEntry(sessionSkillInputCache, sessionPath, currentStat.size, currentStat.mtimeMs)
  if (cached) return cached

  const sessionLogRaw = await readCachedSessionText(sessionPath, currentStat)
  const skillsByTurnId = buildSessionSkillInputsByTurn(sessionLogRaw)
  setCachedEntry(sessionSkillInputCache, sessionPath, currentStat.size, currentStat.mtimeMs, skillsByTurnId)
  return skillsByTurnId
}

export async function readSessionSkillInputsInRange(
  sessionPath: string,
  range: { start: number; end: number },
): Promise<Map<string, SessionRecoveredSkillInput[]>> {
  if (range.start === range.end) return new Map()
  const file = createReadStream(sessionPath, { start: range.start, end: range.end - 1, encoding: 'utf8' })
  const lines = createInterface({ input: file, crlfDelay: Infinity })
  const records: string[] = []
  let fileError: Error | undefined
  const stop = (error: Error) => {
    fileError = error
    lines.close()
  }
  file.once('error', stop)
  lines.once('error', stop)
  try {
    for await (const line of lines) {
      const header = line.slice(0, 180)
      if (header.includes('"turn_context"') || header.includes('"task_started"')
        || (header.includes('"response_item"') && (line.includes('<skill>') || line.includes('\\u003cskill')))) {
        records.push(line)
      }
    }
    if (fileError) throw fileError
    return buildSessionSkillInputsByTurn(records.join('\n'))
  } finally {
    lines.close()
    file.destroy()
  }
}

export function mergeSessionSkillInputsIntoTurnsFromMap(
  turns: unknown[],
  skillsByTurnId: Map<string, SessionRecoveredSkillInput[]>,
): unknown[] {
  if (turns.length === 0 || skillsByTurnId.size === 0) return turns

  let hasTurnIds = false
  for (const turn of turns) {
    const turnRecord = asRecord(turn)
    if (readNonEmptyString(turnRecord?.id)) {
      hasTurnIds = true
      break
    }
  }
  if (!hasTurnIds) return turns

  let changed = false
  const nextTurns = turns.map((turn) => {
    const turnRecord = asRecord(turn)
    const turnId = readNonEmptyString(turnRecord?.id)
    const skills = turnId ? skillsByTurnId.get(turnId) : undefined
    const items = Array.isArray(turnRecord?.items) ? turnRecord.items : null
    if (!turnRecord || !skills || skills.length === 0 || !items) return turn

    let targetUserMessageIndex = -1
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const itemRecord = asRecord(items[index])
      if (itemRecord?.type === 'userMessage' && Array.isArray(itemRecord.content)) {
        targetUserMessageIndex = index
        break
      }
    }
    if (targetUserMessageIndex < 0) return turn

    let addedToMessage = false
    const nextItems = items.map((item, index) => {
      const itemRecord = asRecord(item)
      const content = Array.isArray(itemRecord?.content) ? itemRecord.content : null
      if (index !== targetUserMessageIndex || itemRecord?.type !== 'userMessage' || !content) return item

      const existingSkillPaths = new Set<string>()
      for (const contentItem of content) {
        const contentRecord = asRecord(contentItem)
        const path = typeof contentRecord?.path === 'string' ? contentRecord.path.trim() : ''
        if ((contentRecord?.type === 'skill' || contentRecord?.type === 'mention') && path) {
          existingSkillPaths.add(path)
        }
      }
      const missingSkills = skills.filter((skill) => !existingSkillPaths.has(skill.path))
      if (missingSkills.length === 0) return item

      addedToMessage = true
      changed = true
      return {
        ...itemRecord,
        content: [
          ...content,
          ...missingSkills.map((skill) => ({
            type: skill.path.startsWith('plugin://') ? 'mention' : 'skill',
            name: skill.name,
            path: skill.path,
          })),
        ],
      }
    })

    return addedToMessage ? { ...turnRecord, items: nextItems } : turn
  })

  return changed ? nextTurns : turns
}

export function mergeSessionSkillInputsIntoTurns(turns: unknown[], sessionLogRaw: string): unknown[] {
  return mergeSessionSkillInputsIntoTurnsFromMap(turns, buildSessionSkillInputsByTurn(sessionLogRaw))
}

function countRecoveredContentLines(value: string): number {
  if (!value) return 0
  const normalized = value.includes('\r') ? value.replace(/\r\n/g, '\n') : value
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  if (!trimmed) return 0
  let count = 1
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) count += 1
  }
  return count
}

function countRecoveredPatchLines(value: string): { addedLineCount: number; removedLineCount: number } {
  let addedLineCount = 0
  let removedLineCount = 0

  forEachNonEmptyLine(value, (line) => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return
    if (line.startsWith('+')) {
      addedLineCount += 1
      return
    }
    if (line.startsWith('-')) {
      removedLineCount += 1
    }
  })

  return { addedLineCount, removedLineCount }
}

function mergeRecoveredDiff(first: string, second: string): string {
  if (!first) return second
  if (!second || first === second) return first
  return `${first}\n${second}`.trim()
}

function mergeRecoveredFileChange(
  first: SessionRecoveredFileChange,
  second: SessionRecoveredFileChange,
): SessionRecoveredFileChange {
  const operation = first.operation === 'add' || second.operation === 'add'
    ? 'add'
    : first.operation === 'delete' || second.operation === 'delete'
      ? 'delete'
      : 'update'

  return {
    path: second.path || first.path,
    operation,
    movedToPath: second.movedToPath ?? first.movedToPath ?? null,
    diff: mergeRecoveredDiff(first.diff, second.diff),
    addedLineCount: first.addedLineCount + second.addedLineCount,
    removedLineCount: first.removedLineCount + second.removedLineCount,
  }
}

function isApplyPatchSectionBoundary(value: string): boolean {
  return value.startsWith('*** Update File: ')
    || value.startsWith('*** Add File: ')
    || value.startsWith('*** Delete File: ')
    || value === '*** End Patch'
}

export function parseApplyPatchInput(input: string): SessionRecoveredFileChange[] {
  const normalized = input.includes('\r') ? input.replace(/\r\n/g, '\n') : input
  const lines = normalized.split('\n')
  const changes: SessionRecoveredFileChange[] = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''

    if (line.startsWith('*** Add File: ')) {
      const path = line.slice('*** Add File: '.length).trim()
      const contentLines: string[] = []
      for (index += 1; index < lines.length; index += 1) {
        const nextLine = lines[index] ?? ''
        if (isApplyPatchSectionBoundary(nextLine)) {
          index -= 1
          break
        }
        contentLines.push(nextLine.startsWith('+') ? nextLine.slice(1) : nextLine)
      }
      const diff = contentLines.join('\n').trimEnd()
      if (path) {
        changes.push({
          path,
          operation: 'add',
          movedToPath: null,
          diff,
          addedLineCount: countRecoveredContentLines(diff),
          removedLineCount: 0,
        })
      }
      continue
    }

    if (line.startsWith('*** Delete File: ')) {
      const path = line.slice('*** Delete File: '.length).trim()
      if (path) {
        changes.push({
          path,
          operation: 'delete',
          movedToPath: null,
          diff: '',
          addedLineCount: 0,
          removedLineCount: 0,
        })
      }
      continue
    }

    if (line.startsWith('*** Update File: ')) {
      const path = line.slice('*** Update File: '.length).trim()
      let movedToPath: string | null = null
      const diffLines: string[] = []

      for (index += 1; index < lines.length; index += 1) {
        const nextLine = lines[index] ?? ''
        if (nextLine.startsWith('*** Move to: ')) {
          const moved = nextLine.slice('*** Move to: '.length).trim()
          movedToPath = moved || null
          continue
        }
        if (isApplyPatchSectionBoundary(nextLine)) {
          index -= 1
          break
        }
        diffLines.push(nextLine)
      }

      const diff = diffLines.join('\n').trimEnd()
      const counts = countRecoveredPatchLines(diff)
      if (path) {
        changes.push({
          path,
          operation: 'update',
          movedToPath,
          diff,
          ...counts,
        })
      }
    }
  }

  return changes
}

function collectRawFileChangesByTurn(sessionLogRaw: string): Map<string, SessionRecoveredFileChange[]> {
  const collectedByTurnId = new Map<string, SessionRecoveredFileChange[]>()
  let currentTurnId = ''

  forEachNonEmptyLine(sessionLogRaw, (line) => {
    if (!line.includes('turn_context') && !line.includes('apply_patch')) return

    let row: Record<string, unknown> | null = null
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    if (row.type === 'turn_context') {
      const payloadRecord = asRecord(row.payload)
      currentTurnId = readNonEmptyString(payloadRecord?.turn_id) || currentTurnId
      return
    }

    if (row.type !== 'response_item' || !currentTurnId) return

    const payloadRecord = asRecord(row.payload)
    if (
      payloadRecord?.type !== 'custom_tool_call'
      || payloadRecord.name !== 'apply_patch'
      || payloadRecord.status !== 'completed'
    ) {
      return
    }

    const input = readNonEmptyString(payloadRecord.input)
    if (!input) return

    const parsedChanges = parseApplyPatchInput(input)
    if (parsedChanges.length === 0) return

    const previous = collectedByTurnId.get(currentTurnId) ?? []
    previous.push(...parsedChanges)
    collectedByTurnId.set(currentTurnId, previous)
  })

  return collectedByTurnId
}

function finalizeTurnFileChanges(
  turnIndexById: Map<string, number>,
  collectedByTurnId: Map<string, SessionRecoveredFileChange[]>,
): SessionRecoveredTurnFileChanges[] {
  const recovered: SessionRecoveredTurnFileChanges[] = []
  for (const [turnId, fileChanges] of collectedByTurnId.entries()) {
    const turnIndex = turnIndexById.get(turnId)
    if (typeof turnIndex !== 'number' || fileChanges.length === 0) continue

    const mergedByPath = new Map<string, SessionRecoveredFileChange>()
    for (const fileChange of fileChanges) {
      const key = `${fileChange.path}\u0000${fileChange.movedToPath ?? ''}`
      const previous = mergedByPath.get(key)
      mergedByPath.set(key, previous ? mergeRecoveredFileChange(previous, fileChange) : { ...fileChange })
    }

    recovered.push({
      turnId,
      turnIndex,
      fileChanges: Array.from(mergedByPath.values()),
    })
  }

  return recovered.sort((first, second) => first.turnIndex - second.turnIndex)
}

function buildTurnIndexById(threadReadPayload: unknown): Map<string, number> {
  const payload = asRecord(threadReadPayload)
  const thread = asRecord(payload?.thread)
  const turns = Array.isArray(thread?.turns) ? thread.turns : []
  const turnIndexById = new Map<string, number>()

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turnRecord = asRecord(turns[turnIndex])
    const turnId = readNonEmptyString(turnRecord?.id)
    if (turnId) {
      turnIndexById.set(turnId, turnIndex)
    }
  }
  return turnIndexById
}

export function buildSessionFileChangeFallback(
  threadReadPayload: unknown,
  sessionLogRaw: string,
): SessionRecoveredTurnFileChanges[] {
  const turnIndexById = buildTurnIndexById(threadReadPayload)
  if (turnIndexById.size === 0) return []
  return finalizeTurnFileChanges(turnIndexById, collectRawFileChangesByTurn(sessionLogRaw))
}

export async function readCachedSessionFileChangeFallback(
  threadReadPayload: unknown,
  sessionPath: string,
): Promise<SessionRecoveredTurnFileChanges[]> {
  const turnIndexById = buildTurnIndexById(threadReadPayload)
  if (turnIndexById.size === 0) return []

  const sessionStat = await stat(sessionPath)
  let collected = getCachedEntry(sessionFilePatchCache, sessionPath, sessionStat.size, sessionStat.mtimeMs)
  if (!collected) {
    const sessionLogRaw = await readCachedSessionText(sessionPath, sessionStat)
    collected = collectRawFileChangesByTurn(sessionLogRaw)
    setCachedEntry(sessionFilePatchCache, sessionPath, sessionStat.size, sessionStat.mtimeMs, collected)
  }
  return finalizeTurnFileChanges(turnIndexById, collected)
}

function parseExecCommandOutput(output: string): { exitCode: number | null; wallTime: number | null; cleanOutput: string } {
  let exitCode: number | null = null
  let wallTime: number | null = null
  const outputLines: string[] = []
  let pastHeader = false

  let start = 0
  const len = output.length
  while (start <= len) {
    const nlIndex = output.indexOf('\n', start)
    const end = nlIndex === -1 ? len : nlIndex
    const line = output.slice(start, end)
    if (!pastHeader) {
      const exitMatch = line.match(EXEC_EXIT_CODE_REGEX)
      if (exitMatch) {
        exitCode = Number.parseInt(exitMatch[1]!, 10)
        if (nlIndex === -1) break
        start = nlIndex + 1
        continue
      }
      const wallMatch = line.match(EXEC_WALL_TIME_REGEX)
      if (wallMatch) {
        wallTime = Math.round(Number.parseFloat(wallMatch[1]!) * 1000)
        if (nlIndex === -1) break
        start = nlIndex + 1
        continue
      }
      if (line.startsWith('Command:') || line.startsWith('Chunk ID:') || line.startsWith('Original token count:')) {
        if (nlIndex === -1) break
        start = nlIndex + 1
        continue
      }
      if (line === 'Output:') {
        pastHeader = true
        if (nlIndex === -1) break
        start = nlIndex + 1
        continue
      }
    }
    outputLines.push(line)
    if (nlIndex === -1) break
    start = nlIndex + 1
  }

  return { exitCode, wallTime, cleanOutput: outputLines.join('\n').trimEnd() }
}

export function buildSessionItemOrder(
  sessionLogRaw: string,
  turnIds?: Set<string>,
): Map<string, SessionItemSlot[]> {
  let currentTurnId = ''
  const orderByTurnId = new Map<string, SessionItemSlot[]>()
  const callIdToCommand = new Map<string, SessionRecoveredCommand>()

  forEachNonEmptyLine(sessionLogRaw, (line) => {
    if (
      !line.includes('turn_context')
      && !line.includes('task_started')
      && !line.includes('assistant')
      && !line.includes('exec_command')
      && !line.includes('function_call_output')
      && !line.includes('apply_patch')
    ) {
      return
    }

    let row: Record<string, unknown> | null = null
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    if (row.type === 'turn_context') {
      const p = asRecord(row.payload)
      currentTurnId = readNonEmptyString(p?.turn_id) || currentTurnId
      return
    }
    if (row.type === 'event_msg') {
      const p = asRecord(row.payload)
      if (p?.type === 'task_started') {
        currentTurnId = readNonEmptyString(p.turn_id) || currentTurnId
      }
      return
    }

    if (row.type !== 'response_item' || !currentTurnId || (turnIds && !turnIds.has(currentTurnId))) return
    const payload = asRecord(row.payload)
    if (!payload) return

    let slots = orderByTurnId.get(currentTurnId)
    if (!slots) {
      slots = []
      orderByTurnId.set(currentTurnId, slots)
    }

    if (payload.type === 'message' && payload.role === 'assistant') {
      slots.push({ type: 'agentMessage' })
      return
    }

    if (payload.type === 'function_call' && payload.name === 'exec_command') {
      const callId = readNonEmptyString(payload.call_id)
      if (!callId) return
      let cmd = ''
      try {
        const args = JSON.parse(payload.arguments as string) as Record<string, unknown>
        cmd = typeof args.cmd === 'string' ? args.cmd : ''
      } catch { /* empty */ }
      const command: SessionRecoveredCommand = {
        id: `session-cmd-${callId}`,
        type: 'commandExecution',
        command: cmd,
        cwd: null,
        status: 'completed',
        aggregatedOutput: '',
        exitCode: null,
        durationMs: null,
      }
      callIdToCommand.set(callId, command)
      slots.push({ type: 'commandExecution', command })
      return
    }

    if (payload.type === 'function_call_output') {
      const callId = readNonEmptyString(payload.call_id)
      if (!callId) return
      const existing = callIdToCommand.get(callId)
      if (!existing) return
      const rawOutput = typeof payload.output === 'string' ? payload.output : ''
      const parsed = parseExecCommandOutput(rawOutput)
      existing.aggregatedOutput = parsed.cleanOutput
      existing.exitCode = parsed.exitCode
      existing.durationMs = parsed.wallTime
      existing.status = parsed.exitCode === 0 || parsed.exitCode === null ? 'completed' : 'failed'
      return
    }

    if (payload.type === 'custom_tool_call' && payload.name === 'apply_patch' && payload.status === 'completed') {
      const input = typeof payload.input === 'string' ? payload.input : ''
      const callId = readNonEmptyString(payload.call_id)
      if (!input || !callId) return
      const parsedChanges = parseApplyPatchInput(input)
      if (parsedChanges.length === 0) return
      const fcItem: SessionRecoveredFileChangeItem = {
        id: `session-fc-${callId}`,
        type: 'fileChange',
        status: 'completed',
        changes: parsedChanges.map((fc) => ({
          ...fc,
          kind: { type: fc.operation, ...(fc.movedToPath ? { move_path: fc.movedToPath } : {}) },
        })),
      }
      slots.push({ type: 'fileChange', fileChange: fcItem })
    }
  })

  return orderByTurnId
}

export async function readCachedSessionItemOrder(
  sessionPath: string,
  sessionStat?: { size: number; mtimeMs: number },
): Promise<Map<string, SessionItemSlot[]>> {
  const currentStat = sessionStat ?? await stat(sessionPath)
  const cached = getCachedEntry(sessionItemOrderCache, sessionPath, currentStat.size, currentStat.mtimeMs)
  if (cached) return cached

  const sessionLogRaw = await readCachedSessionText(sessionPath, currentStat)
  const orderByTurnId = buildSessionItemOrder(sessionLogRaw)
  setCachedEntry(sessionItemOrderCache, sessionPath, currentStat.size, currentStat.mtimeMs, orderByTurnId)
  return orderByTurnId
}

function extractFilePathsFromCommand(cmd: string, cwd: string): string[] {
  const paths: string[] = []
  const absPathPattern = /(?:^|\s|>>|>|<)(\/?(?:Users|home|tmp|var|etc|root)\/[^\s;|&><"']+)/g
  let match: RegExpExecArray | null
  while ((match = absPathPattern.exec(cmd)) !== null) {
    const p = match[1]?.trim()
    if (p && !p.endsWith('/') && !p.startsWith('-')) paths.push(p)
  }

  const redirectPattern = /(?:>>?|cat\s*>\s*)([^\s;|&><"']+)/g
  while ((match = redirectPattern.exec(cmd)) !== null) {
    const p = match[1]?.trim()
    if (p && !p.startsWith('-') && !p.startsWith('/dev/')) {
      paths.push(isAbsolute(p) ? p : join(cwd, p))
    }
  }

  return [...new Set(paths)]
}

export function collectFileChangesForTurns(
  sessionLogRaw: string,
  turnIdsToRevert: Set<string>,
  cwd: string,
): Map<string, CollectedTurnFileInfo> {
  let currentTurnId = ''
  const infoByTurnId = new Map<string, CollectedTurnFileInfo>()

  forEachNonEmptyLine(sessionLogRaw, (line) => {
    if (
      !line.includes('turn_context')
      && !line.includes('task_started')
      && !line.includes('apply_patch')
      && !line.includes('exec_command')
    ) {
      return
    }

    let row: Record<string, unknown> | null = null
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    if (row.type === 'turn_context') {
      const p = asRecord(row.payload)
      currentTurnId = readNonEmptyString(p?.turn_id) || currentTurnId
      return
    }
    if (row.type === 'event_msg') {
      const p = asRecord(row.payload)
      if (p?.type === 'task_started') {
        currentTurnId = readNonEmptyString(p.turn_id) || currentTurnId
      }
      return
    }

    if (row.type !== 'response_item' || !currentTurnId || !turnIdsToRevert.has(currentTurnId)) return
    const payload = asRecord(row.payload)
    if (!payload) return

    let info = infoByTurnId.get(currentTurnId)
    if (!info) {
      info = { patchInputs: [], commandFilePaths: [] }
      infoByTurnId.set(currentTurnId, info)
    }

    if (payload.type === 'custom_tool_call' && payload.name === 'apply_patch' && payload.status === 'completed') {
      const input = typeof payload.input === 'string' ? payload.input : ''
      const callId = readNonEmptyString(payload.call_id)
      if (input && callId) {
        info.patchInputs.push({ callId, input })
      }
    }

    if (payload.type === 'function_call' && payload.name === 'exec_command') {
      let cmd = ''
      try {
        const args = JSON.parse(payload.arguments as string) as Record<string, unknown>
        cmd = typeof args.cmd === 'string' ? args.cmd : ''
      } catch { /* empty */ }
      if (cmd) {
        const extracted = extractFilePathsFromCommand(cmd, cwd)
        for (const p of extracted) {
          if (!info.commandFilePaths.includes(p)) info.commandFilePaths.push(p)
        }
      }
    }
  })

  return infoByTurnId
}

export function reverseV4aDiff(fileContent: string, diffText: string): string | null {
  const fileLines = fileContent.split('\n')
  const rawDiffLines = diffText.split('\n')
  while (rawDiffLines.length > 0 && rawDiffLines[rawDiffLines.length - 1]?.trim() === '') rawDiffLines.pop()
  const result = [...fileLines]

  type DiffEntry = { type: 'context' | 'add' | 'remove'; text: string }
  const hunks: DiffEntry[][] = []
  let currentHunk: DiffEntry[] | null = null

  for (const dl of rawDiffLines) {
    if (dl.startsWith('@@')) {
      if (currentHunk) hunks.push(currentHunk)
      currentHunk = []
      continue
    }
    if (!currentHunk) continue
    if (dl.startsWith('+')) {
      currentHunk.push({ type: 'add', text: dl.slice(1) })
    } else if (dl.startsWith('-')) {
      currentHunk.push({ type: 'remove', text: dl.slice(1) })
    } else if (dl.startsWith(' ')) {
      currentHunk.push({ type: 'context', text: dl.slice(1) })
    } else {
      currentHunk.push({ type: 'context', text: dl })
    }
  }
  if (currentHunk) hunks.push(currentHunk)

  for (let hi = hunks.length - 1; hi >= 0; hi--) {
    const hunk = hunks[hi]!
    const expectedSequence = hunk
      .filter((e) => e.type === 'context' || e.type === 'add')
      .map((e) => e.text)

    if (expectedSequence.length === 0) continue

    let seqStart = -1
    outer: for (let ri = result.length - expectedSequence.length; ri >= 0; ri--) {
      for (let si = 0; si < expectedSequence.length; si++) {
        if (result[ri + si] !== expectedSequence[si]) continue outer
      }
      seqStart = ri
      break
    }

    if (seqStart < 0) return null

    const newLines: string[] = []
    let seqIdx = 0
    for (const entry of hunk) {
      if (entry.type === 'context') {
        newLines.push(result[seqStart + seqIdx]!)
        seqIdx++
      } else if (entry.type === 'add') {
        seqIdx++
      } else if (entry.type === 'remove') {
        newLines.push(entry.text)
      }
    }

    result.splice(seqStart, expectedSequence.length, ...newLines)
  }

  return result.join('\n')
}

function matchesSequenceAt(haystack: string[], startIndex: number, expected: string[]): boolean {
  for (let si = 0; si < expected.length; si += 1) {
    if (haystack[startIndex + si] !== expected[si]) return false
  }
  return true
}

function findSequenceNearStart(haystack: string[], expected: string[], preferredStart: number): number {
  const maxStart = haystack.length - expected.length
  if (maxStart < 0) return -1
  const clampedPreferred = Math.min(preferredStart, maxStart)
  for (let ri = clampedPreferred; ri <= maxStart; ri += 1) {
    if (matchesSequenceAt(haystack, ri, expected)) return ri
  }
  for (let ri = clampedPreferred - 1; ri >= 0; ri -= 1) {
    if (matchesSequenceAt(haystack, ri, expected)) return ri
  }
  return -1
}

export function applyV4aDiff(fileContent: string, diffText: string): string | null {
  const fileLines = fileContent === '' ? [] : fileContent.split('\n')
  const rawDiffLines = diffText.split('\n')
  while (rawDiffLines.length > 0 && rawDiffLines[rawDiffLines.length - 1]?.trim() === '') rawDiffLines.pop()
  const result = [...fileLines]

  type DiffEntry = { type: 'context' | 'add' | 'remove'; text: string }
  type DiffHunk = { oldStart: number; entries: DiffEntry[] }
  const hunks: DiffHunk[] = []
  let currentHunk: DiffHunk | null = null

  for (const dl of rawDiffLines) {
    const hunkMatch = dl.match(DIFF_HUNK_HEADER_REGEX)
    if (hunkMatch) {
      if (currentHunk) hunks.push(currentHunk)
      currentHunk = { oldStart: Math.max(Number(hunkMatch[1] ?? '1') - 1, 0), entries: [] }
      continue
    }
    if (!currentHunk) continue
    if (dl.startsWith('+')) {
      currentHunk.entries.push({ type: 'add', text: dl.slice(1) })
    } else if (dl.startsWith('-')) {
      currentHunk.entries.push({ type: 'remove', text: dl.slice(1) })
    } else if (dl.startsWith(' ')) {
      currentHunk.entries.push({ type: 'context', text: dl.slice(1) })
    } else {
      currentHunk.entries.push({ type: 'context', text: dl })
    }
  }
  if (currentHunk) hunks.push(currentHunk)

  for (const hunk of hunks) {
    const expectedSequence = hunk.entries
      .filter((e) => e.type === 'context' || e.type === 'remove')
      .map((e) => e.text)

    const seqStart = expectedSequence.length === 0
      ? Math.min(hunk.oldStart, result.length)
      : findSequenceNearStart(result, expectedSequence, hunk.oldStart)

    if (seqStart < 0) return null

    const newLines: string[] = []
    let seqIdx = 0
    for (const entry of hunk.entries) {
      if (entry.type === 'context') {
        newLines.push(result[seqStart + seqIdx]!)
        seqIdx++
      } else if (entry.type === 'remove') {
        seqIdx++
      } else if (entry.type === 'add') {
        newLines.push(entry.text)
      }
    }

    result.splice(seqStart, expectedSequence.length, ...newLines)
  }

  return result.join('\n')
}

export function mergeSessionCommandsIntoTurnsFromOrder(
  turns: unknown[],
  orderByTurnId: Map<string, SessionItemSlot[]>,
): unknown[] {
  if (turns.length === 0 || orderByTurnId.size === 0) return turns

  return turns.map((turn) => {
    const turnRecord = asRecord(turn)
    if (!turnRecord) return turn
    const turnId = readNonEmptyString(turnRecord.id)
    if (!turnId) return turn

    const slots = orderByTurnId.get(turnId)
    if (!slots || slots.length === 0) return turn

    const existingItems = Array.isArray(turnRecord.items) ? (turnRecord.items as Record<string, unknown>[]) : []
    const alreadyHasRecoveredItems = existingItems.some(
      (it) => it.type === 'commandExecution' || it.type === 'fileChange',
    )
    if (alreadyHasRecoveredItems) return turn

    const agentMessages: Record<string, unknown>[] = []
    const nonAgentNonUserItems: Record<string, unknown>[] = []
    const userMessages: Record<string, unknown>[] = []
    for (const item of existingItems) {
      if (item.type === 'agentMessage') agentMessages.push(item)
      else if (item.type === 'userMessage') userMessages.push(item)
      else nonAgentNonUserItems.push(item)
    }

    let agentIdx = 0
    const interleaved: Record<string, unknown>[] = [...userMessages]

    for (const slot of slots) {
      if (slot.type === 'agentMessage') {
        if (agentIdx < agentMessages.length) {
          interleaved.push(agentMessages[agentIdx]!)
          agentIdx++
        }
      } else if (slot.type === 'commandExecution' && slot.command) {
        interleaved.push(slot.command as unknown as Record<string, unknown>)
      } else if (slot.type === 'fileChange' && slot.fileChange) {
        interleaved.push(slot.fileChange as unknown as Record<string, unknown>)
      }
    }

    while (agentIdx < agentMessages.length) {
      interleaved.push(agentMessages[agentIdx]!)
      agentIdx++
    }

    interleaved.push(...nonAgentNonUserItems)

    return {
      ...turnRecord,
      items: interleaved,
    }
  })
}

export function mergeSessionCommandsIntoTurns(turns: unknown[], sessionLogRaw: string): unknown[] {
  const turnIds = new Set<string>()
  for (const turn of turns) {
    const turnRecord = asRecord(turn)
    const turnId = readNonEmptyString(turnRecord?.id)
    if (turnId) turnIds.add(turnId)
  }
  if (turnIds.size === 0) return turns
  return mergeSessionCommandsIntoTurnsFromOrder(turns, buildSessionItemOrder(sessionLogRaw, turnIds))
}

export async function readCachedSessionCommandsMergedTurns(
  turns: unknown[],
  sessionPath: string,
  sessionStat?: { size: number; mtimeMs: number },
): Promise<unknown[]> {
  if (turns.length === 0) return turns
  const orderByTurnId = await readCachedSessionItemOrder(sessionPath, sessionStat)
  return mergeSessionCommandsIntoTurnsFromOrder(turns, orderByTurnId)
}
