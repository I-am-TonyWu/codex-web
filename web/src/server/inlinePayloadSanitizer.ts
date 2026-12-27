import { createHash } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const THREAD_METHODS_WITH_TURNS = new Set([
  'thread/read',
  'thread/resume',
  'thread/fork',
  'thread/rollback',
])

const INLINE_IMAGE_FIELD_NAMES = new Set([
  'b64_json',
  'image',
  'image_url',
  'images',
  'result',
  'url',
])

const DATA_URL_HEADER_REGEX = /^data:([^;,]*)(;base64)?,(.*)$/isu
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

type InlinePayloadSanitizeContext = {
  turnId: string
  itemId: string
  blockIndex: number
  fieldName?: string
}

const ensuredMediaDirs = new Set<string>()
const persistedMediaPaths = new Set<string>()

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isInlineDataUrl(value: string): boolean {
  return /^data:/iu.test(value.trim())
}

function inferImageMimeTypeFromBytes(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    bytes.length >= 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  return null
}

function inferImageMimeTypeFromBase64(value: string): string | null {
  const compact = value.trim().replace(/\s+/gu, '')
  if (compact.length < 32 || !BASE64_PATTERN.test(compact)) return null
  try {
    return inferImageMimeTypeFromBytes(Buffer.from(compact.slice(0, 64), 'base64'))
  } catch {
    return null
  }
}

function normalizeBase64ImageDataUrl(value: string, mimeType: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (isInlineDataUrl(trimmed)) {
    return /^data:image\//iu.test(trimmed) ? trimmed : null
  }
  const compact = trimmed.replace(/\s+/gu, '')
  const inferredMimeType = inferImageMimeTypeFromBase64(compact)
  if (!inferredMimeType) return null
  const normalizedMimeType = mimeType.trim().toLowerCase()
  const finalMimeType = normalizedMimeType.startsWith('image/') && normalizedMimeType !== 'image/*'
    ? normalizedMimeType
    : inferredMimeType
  return `data:${finalMimeType};base64,${compact}`
}

function extensionFromMimeType(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase()
  if (normalized === 'image/png') return '.png'
  if (normalized === 'image/jpeg') return '.jpg'
  if (normalized === 'image/webp') return '.webp'
  if (normalized === 'image/gif') return '.gif'
  if (normalized === 'image/svg+xml') return '.svg'
  if (normalized === 'application/pdf') return '.pdf'
  return ''
}

function toAttachmentLinkTarget(block: Record<string, unknown>, fallback: string): string {
  const candidate = asNonEmptyString(block.path)
    ?? asNonEmptyString(block.file_path)
    ?? asNonEmptyString(block.filename)
    ?? asNonEmptyString(block.file_id)
    ?? fallback
  if (candidate.startsWith('file://')) return candidate
  if (candidate.startsWith('/')) return `file://${candidate}`
  return `attachment://${candidate}`
}

async function persistInlineDataUrlToLocalFile(dataUrl: string, baseName: string): Promise<string | null> {
  const trimmed = dataUrl.trim()
  const match = DATA_URL_HEADER_REGEX.exec(trimmed)
  if (!match) return null
  const mimeType = (match[1] ?? '').trim().toLowerCase()
  const encodedPayload = match[3] ?? ''
  let bytes: Buffer
  try {
    bytes = match[2]
      ? Buffer.from(encodedPayload, 'base64')
      : Buffer.from(decodeURIComponent(encodedPayload), 'utf8')
  } catch {
    return null
  }
  if (bytes.length === 0) return null

  const hash = createHash('sha1').update(bytes).digest('hex')
  const ext = extensionFromMimeType(mimeType)
  const mediaDir = join(tmpdir(), 'codex-web-inline-media')
  if (!ensuredMediaDirs.has(mediaDir)) {
    await mkdir(mediaDir, { recursive: true })
    ensuredMediaDirs.add(mediaDir)
  }
  const filePath = join(mediaDir, `${baseName}-${hash}${ext}`)
  if (persistedMediaPaths.has(filePath)) {
    return filePath
  }
  try {
    await stat(filePath)
  } catch {
    await writeFile(filePath, bytes)
  }
  if (persistedMediaPaths.size >= 2048) {
    persistedMediaPaths.clear()
  }
  persistedMediaPaths.add(filePath)
  return filePath
}

function toLocalImageProxyUrl(path: string): string {
  return `/codex-local-image?path=${encodeURIComponent(path)}`
}

async function sanitizeInlineImageString(
  value: string,
  context: InlinePayloadSanitizeContext,
): Promise<{ value: string; changed: boolean }> {
  if (typeof context.fieldName !== 'string' || !INLINE_IMAGE_FIELD_NAMES.has(context.fieldName)) {
    return { value, changed: false }
  }
  if (value.length < 16) return { value, changed: false }

  const dataUrl = normalizeBase64ImageDataUrl(value, 'image/*')
  if (!dataUrl) return { value, changed: false }

  const localUrl = await persistInlineDataUrlToLocalFile(
    dataUrl,
    `inline-image-${context.turnId}-${context.itemId}-${context.fieldName}-${String(context.blockIndex)}`,
  )
  if (!localUrl) return { value, changed: false }

  return { value: toLocalImageProxyUrl(localUrl), changed: true }
}

async function sanitizeInlineUserContentBlock(
  record: Record<string, unknown>,
  context: InlinePayloadSanitizeContext,
): Promise<unknown> {
  const type = asNonEmptyString(record.type) ?? ''
  const imageUrl = asNonEmptyString(record.url) ?? asNonEmptyString(record.image_url)
  if (imageUrl && isInlineDataUrl(imageUrl)) {
    const localUrl = await persistInlineDataUrlToLocalFile(
      imageUrl,
      `inline-image-${context.turnId}-${context.itemId}-${String(context.blockIndex)}`,
    )
    if (localUrl) {
      const nextRecord = { ...record }
      if (typeof record.url === 'string') {
        nextRecord.url = toLocalImageProxyUrl(localUrl)
      }
      if (typeof record.image_url === 'string') {
        nextRecord.image_url = toLocalImageProxyUrl(localUrl)
      }
      return {
        ...nextRecord,
        type: 'image',
      }
    }
    const target = toAttachmentLinkTarget(record, `inline-image/${context.turnId}/${context.itemId}/${String(context.blockIndex)}`)
    return {
      type: 'text',
      text: `Image attachment: ${target}`,
    }
  }

  if (type === 'imageGeneration' || type === 'image_generation') {
    const rawResult = asNonEmptyString(record.result)
      ?? asNonEmptyString(record.b64_json)
      ?? asNonEmptyString(record.image)
    const mimeType = asNonEmptyString(record.mime_type)
      ?? asNonEmptyString(record.mimeType)
      ?? 'image/png'
    const dataUrl = rawResult ? normalizeBase64ImageDataUrl(rawResult, mimeType) : null
    if (dataUrl) {
      const localUrl = await persistInlineDataUrlToLocalFile(dataUrl, `generated-image-${context.turnId}-${context.itemId}`)
      if (localUrl) {
        const image = { ...record }
        delete image.result
        delete image.b64_json
        delete image.image
        return {
          ...image,
          type: 'imageView',
          path: localUrl,
          imagePurpose: 'generated',
        }
      }
    }
  }

  const inlineFileData = asNonEmptyString(record.file_data)
    ?? asNonEmptyString(record.data)
    ?? asNonEmptyString(record.base64)
  if ((type.includes('file') || type === 'input_file' || type === 'file') && inlineFileData) {
    const mimeType = asNonEmptyString(record.mime_type) ?? 'application/octet-stream'
    const fileDataUrl = `data:${mimeType};base64,${inlineFileData}`
    const localUrl = await persistInlineDataUrlToLocalFile(
      fileDataUrl,
      `inline-file-${context.turnId}-${context.itemId}-${String(context.blockIndex)}`,
    )
    if (localUrl) {
      return {
        type: 'text',
        text: `File attachment: ${localUrl}`,
      }
    }
    const target = toAttachmentLinkTarget(record, `inline-file/${context.turnId}/${context.itemId}/${String(context.blockIndex)}`)
    return {
      type: 'text',
      text: `File attachment: ${target}`,
    }
  }

  return record
}

async function sanitizeInlinePayloadDeep(
  value: unknown,
  context: InlinePayloadSanitizeContext,
): Promise<{ value: unknown; changed: boolean }> {
  if (typeof value === 'string') {
    if (typeof context.fieldName !== 'string' || !INLINE_IMAGE_FIELD_NAMES.has(context.fieldName) || value.length < 16) {
      return { value, changed: false }
    }
    return sanitizeInlineImageString(value, context)
  }

  if (value === null || typeof value !== 'object') {
    return { value, changed: false }
  }

  if (Array.isArray(value)) {
    let nextArray: unknown[] | null = null
    for (let index = 0; index < value.length; index += 1) {
      const child = value[index]
      if (typeof child === 'string' && (typeof context.fieldName !== 'string' || !INLINE_IMAGE_FIELD_NAMES.has(context.fieldName))) {
        if (nextArray) nextArray.push(child)
        continue
      }
      if (child === null || (typeof child !== 'object' && typeof child !== 'string')) {
        if (nextArray) nextArray.push(child)
        continue
      }
      const nested = await sanitizeInlinePayloadDeep(child, {
        turnId: context.turnId,
        itemId: context.itemId,
        blockIndex: index,
        fieldName: context.fieldName,
      })
      if (nested.changed) {
        if (!nextArray) nextArray = value.slice(0, index)
        nextArray.push(nested.value)
      } else if (nextArray) {
        nextArray.push(child)
      }
    }
    return nextArray ? { value: nextArray, changed: true } : { value, changed: false }
  }

  const record = value as Record<string, unknown>
  const maybeBlock = await sanitizeInlineUserContentBlock(record, context)
  if (maybeBlock !== record) {
    return { value: maybeBlock, changed: true }
  }

  let nextRecord: Record<string, unknown> | null = null
  const keys = Object.keys(record)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    const nestedValue = record[key]
    if (typeof nestedValue === 'string' && (!INLINE_IMAGE_FIELD_NAMES.has(key) || nestedValue.length < 16)) {
      if (nextRecord) nextRecord[key] = nestedValue
      continue
    }
    if (nestedValue === null || (typeof nestedValue !== 'object' && typeof nestedValue !== 'string')) {
      if (nextRecord) nextRecord[key] = nestedValue
      continue
    }
    const nested = await sanitizeInlinePayloadDeep(nestedValue, {
      turnId: context.turnId,
      itemId: context.itemId,
      blockIndex: context.blockIndex,
      fieldName: key,
    })
    if (nested.changed) {
      if (!nextRecord) {
        nextRecord = {}
        for (let j = 0; j < i; j += 1) {
          const prevKey = keys[j]!
          nextRecord[prevKey] = record[prevKey]
        }
      }
      nextRecord[key] = nested.value
    } else if (nextRecord) {
      nextRecord[key] = nestedValue
    }
  }

  return nextRecord ? { value: nextRecord, changed: true } : { value, changed: false }
}

export async function sanitizeThreadTurnsInlinePayloads(method: string, result: unknown): Promise<unknown> {
  if (!THREAD_METHODS_WITH_TURNS.has(method)) return result

  const record = asRecord(result)
  const thread = asRecord(record?.thread)
  const turns = Array.isArray(thread?.turns) ? thread.turns : null
  if (!record || !thread || !turns || turns.length === 0) return result

  let nextTurns: unknown[] | null = null
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex]
    const turnRecord = asRecord(turn)
    const turnId = asNonEmptyString(turnRecord?.id) ?? 'turn'
    const items = Array.isArray(turnRecord?.items) ? turnRecord.items : null
    if (!turnRecord || !items) {
      if (nextTurns) nextTurns.push(turn)
      continue
    }

    let nextItems: unknown[] | null = null
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      const item = items[itemIndex]
      const itemRecord = asRecord(item)
      const itemId = asNonEmptyString(itemRecord?.id) ?? 'item'
      if (!itemRecord) {
        if (nextItems) nextItems.push(item)
        continue
      }
      const sanitizedItem = await sanitizeInlinePayloadDeep(itemRecord, {
        turnId,
        itemId,
        blockIndex: itemIndex + turnIndex,
      })
      if (!sanitizedItem.changed) {
        if (nextItems) nextItems.push(item)
        continue
      }
      if (!nextItems) nextItems = items.slice(0, itemIndex)
      nextItems.push(sanitizedItem.value)
    }

    if (!nextItems) {
      if (nextTurns) nextTurns.push(turn)
      continue
    }
    if (!nextTurns) nextTurns = turns.slice(0, turnIndex)
    nextTurns.push({
      ...turnRecord,
      items: nextItems,
    })
  }

  if (!nextTurns) return result
  return {
    ...record,
    thread: {
      ...thread,
      turns: nextTurns,
    },
  }
}
