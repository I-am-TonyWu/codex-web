import { rpcControlHeaders, sendRequestId, clearPendingSend, mutationHeaders, refreshControl, applyControlState, type ControlState } from './conversationControl'
import type { RpcEnvelope, RpcMethodCatalog } from '../types/codex'
import { CodexApiError, extractErrorMessage, isThreadWriterConflict, THREAD_WRITER_CONFLICT_MESSAGE } from './codexErrors'

type RpcRequestBody = {
  method: string
  params?: unknown
  requestId?: string
  conversationView?: 'paged'
  compact?: boolean
  historyRevision?: string
}

export type RpcNotification = {
  method: string
  params: unknown
  atIso: string
}

type ServerRequestReplyBody = {
  id: number
  result?: unknown
  error?: {
    code?: number
    message: string
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export async function rpcCall<T>(method: string, params?: unknown, options?: { conversationView?: boolean; historyRevision?: string; compact?: boolean }): Promise<T> {
  const body: RpcRequestBody = { method, params: params ?? null }
  if (options?.compact) body.compact = true
  if (options?.conversationView) body.conversationView = 'paged'
  if (options?.historyRevision !== undefined) body.historyRevision = options.historyRevision
  const headers = await rpcControlHeaders(method, params)
  const threadId = (params as { threadId?: string } | null)?.threadId
  if (['turn/start', 'turn/steer', 'codexui/queue/steer'].includes(method) && threadId) body.requestId = await sendRequestId(threadId, { method, params: body.params })

  let response: Response
  try {
    response = await fetch('/codex-api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new CodexApiError(
      error instanceof Error ? error.message : `RPC ${method} failed before request was sent`,
      { code: 'network_error', method },
    )
  }

  let payload: unknown = null
  let rawText: string | null = null
  try {
    rawText = await response.text()
    payload = JSON.parse(rawText)
  } catch {
    payload = null
  }

  if (!response.ok) {
    const isHtml = /<!doctype html|<html[\s>]/iu.test(rawText ?? '')
    const detail = extractErrorMessage(payload, '') || (isHtml
      ? '远程连接暂时不可用。请刷新查看对话的最新消息，确认是否已发送，再决定是否重试。'
      : rawText?.slice(0, 500)) || ''
    const prefix = `RPC ${method} failed with HTTP ${response.status}`
    throw new CodexApiError(
      detail ? `${prefix}: ${detail}` : prefix,
      {
        code: 'http_error',
        method,
        status: response.status,
      },
    )
  }

  const control = asRecord(asRecord(payload)?.control)
  if (threadId && control?.threadId === threadId && typeof control.epoch === 'string' && typeof control.version === 'number') applyControlState(control as ControlState)
  const rpcError = asRecord(payload)?.error
  if (rpcError !== undefined && rpcError !== null) {
    const detail = extractErrorMessage(payload, `RPC ${method} failed`)
    const serverCode = asRecord(rpcError)?.code
    if (threadId && body.requestId && serverCode !== 'delivery_uncertain' && serverCode !== 'rpc_error') clearPendingSend(threadId, body.requestId)
    const writerConflict = asRecord(rpcError)?.code === 'thread_writer_conflict' || isThreadWriterConflict(detail)
    throw new CodexApiError(writerConflict ? THREAD_WRITER_CONFLICT_MESSAGE : detail, {
      code: writerConflict ? 'thread_writer_conflict' : serverCode === 'delivery_uncertain' ? 'delivery_uncertain' : typeof serverCode === 'string' && serverCode.startsWith('control_') ? 'control_conflict' : 'rpc_error', method, status: response.status,
    })
  }

  const envelope = payload as RpcEnvelope<T> | null
  if (!envelope || typeof envelope !== 'object' || !('result' in envelope)) {
    throw new CodexApiError(`RPC ${method} returned malformed envelope`, {
      code: 'invalid_response',
      method,
      status: response.status,
    })
  }
  if (['turn/steer', 'codexui/queue/steer'].includes(method) && (envelope.result as { turnId?: string } | null)?.turnId !== (params as { expectedTurnId?: string })?.expectedTurnId) {
    throw new CodexApiError('补充结果未能确认属于原轮次，请核对历史，不会自动重发。', { code: 'delivery_uncertain', method })
  }
  if (threadId && body.requestId) clearPendingSend(threadId, body.requestId)
  const newId = (envelope.result as { thread?: { id?: string } } | null)?.thread?.id
  if ((method === 'thread/start' || method === 'thread/fork') && newId) await refreshControl(newId)
  return envelope.result
}

export async function fetchRpcMethodCatalog(): Promise<string[]> {
  const response = await fetch('/codex-api/meta/methods')

  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw new CodexApiError(
      extractErrorMessage(payload, `Method catalog failed with HTTP ${response.status}`),
      {
        code: 'http_error',
        method: 'meta/methods',
        status: response.status,
      },
    )
  }

  const catalog = payload as RpcMethodCatalog
  return Array.isArray(catalog.data) ? catalog.data : []
}

export async function fetchRpcNotificationCatalog(): Promise<string[]> {
  const response = await fetch('/codex-api/meta/notifications')

  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw new CodexApiError(
      extractErrorMessage(payload, `Notification catalog failed with HTTP ${response.status}`),
      {
        code: 'http_error',
        method: 'meta/notifications',
        status: response.status,
      },
    )
  }

  const catalog = payload as RpcMethodCatalog
  return Array.isArray(catalog.data) ? catalog.data : []
}

function toNotification(value: unknown): RpcNotification | null {
  const record = asRecord(value)
  if (!record) return null
  if (typeof record.method !== 'string' || record.method.length === 0) return null

  const atIso = typeof record.atIso === 'string' && record.atIso.length > 0
    ? record.atIso
    : new Date().toISOString()

  return {
    method: record.method,
    params: record.params ?? null,
    atIso,
  }
}

function emitReadyNotification(
  onNotification: (value: RpcNotification) => void,
  params: unknown = { ok: true },
): void {
  onNotification({
    method: 'ready',
    params,
    atIso: new Date().toISOString(),
  })
}

export function subscribeRpcNotifications(onNotification: (value: RpcNotification) => void): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  let cleanup: (() => void) | null = null
  let closed = false
  let reconnectTimer: number | null = null

  const clearReconnectTimer = () => {
    if (reconnectTimer === null) return
    window.clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const scheduleReconnect = (attach: () => void, attempt: number) => {
    if (closed || reconnectTimer !== null) return
    const delayMs = Math.min(1000 * (2 ** attempt), 10000)
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null
      if (closed) return
      attach()
    }, delayMs)
  }

  const handleNotificationPayload = (payload: unknown) => {
    const notification = toNotification(payload)
    if (notification) {
      onNotification(notification)
    }
  }

  const attachSse = (attempt = 0) => {
    if (typeof EventSource === 'undefined' || closed) return
    cleanup?.()
    const source = new EventSource('/codex-api/events')
    let isConnectionClosed = false

    source.onmessage = (event) => {
      try {
        handleNotificationPayload(JSON.parse(event.data) as unknown)
      } catch {
        // Ignore malformed event payloads and keep stream alive.
      }
    }

    source.addEventListener('ready', (event: MessageEvent<string>) => {
      try {
        const parsed = event.data ? JSON.parse(event.data) as unknown : { ok: true }
        emitReadyNotification(onNotification, parsed)
      } catch {
        emitReadyNotification(onNotification)
      }
    })

    source.onerror = () => {
      if (closed || isConnectionClosed) return
      if (source.readyState === EventSource.CLOSED) {
        isConnectionClosed = true
        source.close()
        scheduleReconnect(() => attachSse(attempt + 1), attempt)
      }
    }

    cleanup = () => {
      isConnectionClosed = true
      source.close()
    }
  }

  const attachWebSocket = (attempt = 0) => {
    if (typeof WebSocket === 'undefined' || closed) {
      attachSse()
      return
    }

    cleanup?.()
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${protocol}//${window.location.host}/codex-api/ws`)
    let didOpen = false
    let intentionallyClosed = false
    let fallbackTimer: number | null = window.setTimeout(() => {
      if (didOpen || closed || intentionallyClosed) return
      intentionallyClosed = true
      socket.close()
      attachSse()
    }, 2500)

    socket.onopen = () => {
      didOpen = true
      clearReconnectTimer()
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
    }

    socket.onmessage = (event) => {
      try {
        handleNotificationPayload(JSON.parse(String(event.data)) as unknown)
      } catch {
        // Ignore malformed event payloads and keep stream alive.
      }
    }

    socket.onerror = () => {
      // Wait for close so we do not race duplicate reconnect/fallback paths.
    }

    socket.onclose = () => {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      if (closed || intentionallyClosed) {
        return
      }
      if (!didOpen) {
        attachSse()
        return
      }
      scheduleReconnect(() => attachWebSocket(attempt + 1), attempt)
    }

    cleanup = () => {
      intentionallyClosed = true
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      socket.close()
    }
  }

  if (typeof WebSocket !== 'undefined') {
    attachWebSocket()
  } else {
    attachSse()
  }

  return () => {
    closed = true
    clearReconnectTimer()
    cleanup?.()
  }
}

export async function respondServerRequest(body: ServerRequestReplyBody): Promise<void> {
  const pending = (await fetchPendingServerRequests()).find((item) => asRecord(item)?.id === body.id)
  const params = asRecord(asRecord(pending)?.params)
  const threadId = String(params?.threadId ?? params?.thread_id ?? '')
  if (!threadId) throw new CodexApiError('无法确认审批所属会话，请刷新。', { code: 'control_conflict' })
  const headers = await mutationHeaders(threadId)
  let response: Response
  try {
    response = await fetch('/codex-api/server-requests/respond', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new CodexApiError(
      error instanceof Error ? error.message : 'Failed to reply to server request',
      { code: 'network_error', method: 'server-requests/respond' },
    )
  }

  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw new CodexApiError(
      extractErrorMessage(payload, `Server request reply failed with HTTP ${response.status}`),
      {
        code: 'http_error',
        method: 'server-requests/respond',
        status: response.status,
      },
    )
  }
}

export async function fetchPendingServerRequests(): Promise<unknown[]> {
  const response = await fetch('/codex-api/server-requests/pending')

  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    throw new CodexApiError(
      extractErrorMessage(payload, `Pending server requests failed with HTTP ${response.status}`),
      {
        code: 'http_error',
        method: 'server-requests/pending',
        status: response.status,
      },
    )
  }

  const record = asRecord(payload)
  const data = record?.data
  return Array.isArray(data) ? data : []
}
