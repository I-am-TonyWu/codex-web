import { fileURLToPath } from 'node:url'
import { dirname, extname, join, resolve, sep } from 'node:path'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createGzip, gzipSync } from 'node:zlib'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createCodexBridgeMiddleware } from './codexAppServerBridge.js'
import { createAuthSession } from './authMiddleware.js'
import { serveHistoryCacheAccess } from './historyCacheAccess.js'
import { createLocalFileRouter } from './localFileRoutes.js'
import { requestPolicy } from './requestPolicy.js'
import { attachNotificationsWebSocket } from './webSocket.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distDir = join(__dirname, '..', 'dist')
const spaEntryFile = join(distDir, 'index.html')

const GZIP_MIN_BYTES = 1024
const COMPRESSIBLE_CONTENT_TYPE_REGEX = /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|wasm)|image\/svg\+xml)/i

export function acceptsGzip(acceptEncodingHeader: string | string[] | undefined): boolean {
  return acceptsEncoding(acceptEncodingHeader, 'gzip')
}

function acceptsEncoding(acceptEncodingHeader: string | string[] | undefined, encoding: 'gzip' | 'br'): boolean {
  const header = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : (acceptEncodingHeader ?? '')
  if (!header.trim()) return false

  let explicitGzipQ: number | null = null
  let wildcardQ: number | null = null

  for (const rawItem of header.split(',')) {
    const item = rawItem.trim()
    if (!item) continue
    const parts = item.split(';')
    const coding = (parts[0] ?? '').trim().toLowerCase()
    if (!coding) continue

    let q = 1
    let validQ = true
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!.trim()
      const eq = param.indexOf('=')
      if (eq <= 0) continue
      if (param.slice(0, eq).trim().toLowerCase() !== 'q') continue
      const parsed = Number(param.slice(eq + 1).trim())
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
        q = parsed
      } else {
        validQ = false
      }
    }
    if (!validQ) continue

    if (coding === encoding || (encoding === 'gzip' && coding === 'x-gzip')) {
      explicitGzipQ = explicitGzipQ === null ? q : Math.max(explicitGzipQ, q)
    } else if (coding === '*') {
      wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q)
    }
  }

  if (explicitGzipQ !== null) {
    return explicitGzipQ > 0
  }
  return wildcardQ !== null && wildcardQ > 0
}

export type ServerOptions = {
  password?: string
}

export type ServerInstance = {
  app: Express
  dispose: () => void
  attachWebSocket: (server: HttpServer) => void
}

function appendVaryHeader(res: ServerResponse, token: string): void {
  const existing = res.getHeader('vary')
  if (!existing) {
    res.setHeader('Vary', token)
    return
  }
  const current = Array.isArray(existing) ? existing.join(', ') : String(existing)
  if (!current.toLowerCase().includes(token.toLowerCase())) {
    res.setHeader('Vary', `${current}, ${token}`)
  }
}

function isCompressibleResponse(res: ServerResponse): boolean {
  if (res.statusCode === 204 || res.statusCode === 304 || res.statusCode === 206 || res.statusCode < 200) {
    return false
  }
  if (res.getHeader('content-encoding') || res.getHeader('content-range')) {
    return false
  }
  const rawContentType = res.getHeader('content-type')
  const contentType = Array.isArray(rawContentType) ? rawContentType[0] ?? '' : String(rawContentType ?? '')
  if (!contentType || contentType.toLowerCase().includes('text/event-stream')) {
    return false
  }
  return COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType)
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8')
  return Buffer.alloc(0)
}

/**
 * Compress JSON and text/asset responses over 1 KB using Node's built-in zlib.
 */
export function gzipCompressionMiddleware(req: IncomingMessage, res: ServerResponse, next: NextFunction): void {
  if (req.method === 'HEAD' || req.method === 'OPTIONS' || req.headers.range) {
    next()
    return
  }
  const url = req.url ?? ''
  if (['/codex-api/events', '/api/v2/events'].includes(url.split('?')[0]!)) {
    next()
    return
  }
  if (!acceptsGzip(req.headers['accept-encoding'])) {
    next()
    return
  }

  const origWrite = res.write.bind(res)
  const origEnd = res.end.bind(res)

  let decided = false
  let gzipStream: ReturnType<typeof createGzip> | null = null
  let pausedForSocket = false
  let syntheticDrain = false
  let endedCallbacks: Array<() => void> = []

  const flushCallbacks = () => {
    const callbacks = endedCallbacks
    endedCallbacks = []
    for (const cb of callbacks) cb()
  }

  const onSocketDrain = () => {
    if (syntheticDrain || !gzipStream || !pausedForSocket) return
    pausedForSocket = false
    gzipStream.resume()
  }

  const cleanupGzip = () => {
    res.off('drain', onSocketDrain)
    if (gzipStream && !gzipStream.destroyed) {
      gzipStream.destroy()
    }
    gzipStream = null
  }

  const startStreamCompression = () => {
    res.removeHeader('content-length')
    res.setHeader('Content-Encoding', 'gzip')
    appendVaryHeader(res, 'Accept-Encoding')
    const stream = createGzip({ level: 6, chunkSize: 64 * 1024 })
    res.on('drain', onSocketDrain)
    res.once('close', cleanupGzip)
    stream.on('data', (chunk: Buffer) => {
      if (!origWrite(chunk) && !pausedForSocket) {
        pausedForSocket = true
        stream.pause()
      }
    })
    stream.on('drain', () => {
      if (!pausedForSocket) {
        syntheticDrain = true
        res.emit('drain')
        syntheticDrain = false
      }
    })
    stream.on('end', () => {
      res.off('drain', onSocketDrain)
      gzipStream = null
      origEnd(() => {
        flushCallbacks()
      })
    })
    stream.on('error', () => {
      cleanupGzip()
      if (!res.destroyed) res.destroy()
    })
    gzipStream = stream
  }

  res.write = ((chunk: unknown, encodingOrCb?: BufferEncoding | ((error?: Error | null) => void), cb?: (error?: Error | null) => void): boolean => {
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    if (!decided) {
      decided = true
      const contentLengthHeader = res.getHeader('content-length')
      const declaredLength = contentLengthHeader !== undefined ? Number(contentLengthHeader) : Number.NaN
      const knownTooSmall = Number.isFinite(declaredLength) && declaredLength < GZIP_MIN_BYTES
      if (!res.headersSent && !knownTooSmall && isCompressibleResponse(res)) {
        startStreamCompression()
      }
    }
    if (gzipStream) {
      const buf = toBuffer(chunk, encoding)
      return callback ? gzipStream.write(buf, callback) : gzipStream.write(buf)
    }
    if (callback) {
      return origWrite(chunk as string | Buffer, encoding ?? 'utf8', callback)
    }
    return encoding ? origWrite(chunk as string | Buffer, encoding) : origWrite(chunk as string | Buffer)
  }) as typeof res.write

  res.end = ((chunk?: unknown, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): ServerResponse => {
    const hasChunk = chunk !== undefined && chunk !== null && typeof chunk !== 'function'
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined
    const callback = typeof chunk === 'function'
      ? (chunk as () => void)
      : (typeof encodingOrCb === 'function' ? encodingOrCb : cb)

    if (gzipStream) {
      if (callback) endedCallbacks.push(callback)
      if (hasChunk) {
        gzipStream.end(toBuffer(chunk, encoding))
      } else {
        gzipStream.end()
      }
      return res
    }

    if (!decided) {
      decided = true
      if (!res.headersSent && hasChunk && isCompressibleResponse(res)) {
        const buf = toBuffer(chunk, encoding)
        if (buf.length >= GZIP_MIN_BYTES) {
          const compressed = gzipSync(buf, { level: 6 })
          if (compressed.length < buf.length) {
            res.setHeader('Content-Encoding', 'gzip')
            appendVaryHeader(res, 'Accept-Encoding')
            res.setHeader('Content-Length', String(compressed.length))
            return callback ? origEnd(compressed, callback) : origEnd(compressed)
          }
        }
      }
    }

    if (callback) {
      return hasChunk
        ? (encoding ? origEnd(chunk, encoding, callback) : origEnd(chunk, callback))
        : origEnd(callback)
    }
    return hasChunk ? (encoding ? origEnd(chunk, encoding) : origEnd(chunk)) : origEnd()
  }) as typeof res.end

  next()
}

function renderFrontendMissingHtml(message: string, details?: string[]): string {
  const lines = details && details.length > 0 ? `<pre>${details.join('\n')}</pre>` : ''
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Codex Web UI Error</title></head>',
    '<body>',
    `<h1>${message}</h1>`,
    lines,
    '<p>Redirecting to chat in 3 seconds...</p>',
    '<p><a href="/">Back to chat</a></p>',
    '<script>',
    'setTimeout(() => { window.location.assign("/") }, 3000)',
    '</script>',
    '</body>',
    '</html>',
  ].join('')
}

const IMMUTABLE_ASSET_MAX_BYTES = 4 * 1024 * 1024
const IMMUTABLE_ASSET_CACHE_LIMIT = 64
const IMMUTABLE_ASSET_MIME_TYPES: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

type CachedAssetEntry = {
  raw: Buffer
  gzip: Buffer | null
  brotli: Buffer | null
  contentType: string
  etagRaw: string
  etagGzip: string
  etagBrotli: string
  mtimeMs: number
  size: number
}

function ifNoneMatchMatches(req: IncomingMessage, ...etags: string[]): boolean {
  const header = req.headers['if-none-match']
  if (typeof header !== 'string' || header.trim() === '') return false
  if (header.trim() === '*') return true
  const candidates = header.split(',').map((token) => token.trim())
  return etags.some((etag) => candidates.includes(etag))
}

/**
 * Serves hashed Vite `/assets/*` files from memory with pre-computed gzip and ETag support.
 */
export function createImmutableAssetsMiddleware(distDir: string): (req: IncomingMessage, res: ServerResponse, next: NextFunction) => void {
  const assetsDir = resolve(distDir, 'assets')
  const assetsPrefix = assetsDir.endsWith(sep) ? assetsDir : `${assetsDir}${sep}`
  const cache = new Map<string, CachedAssetEntry>()

  return (req: IncomingMessage, res: ServerResponse, next: NextFunction) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range) {
      next()
      return
    }

    const rawUrl = req.url ?? ''
    const queryIndex = rawUrl.indexOf('?')
    const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl
    if (!rawPath.startsWith('/assets/')) {
      next()
      return
    }

    let decodedRelPath = ''
    try {
      decodedRelPath = decodeURIComponent(rawPath.slice('/assets/'.length))
    } catch {
      next()
      return
    }
    if (!decodedRelPath || decodedRelPath.includes('\0') || decodedRelPath.includes('\\')) {
      next()
      return
    }

    const fullPath = resolve(assetsDir, decodedRelPath)
    if (!fullPath.startsWith(assetsPrefix)) {
      next()
      return
    }

    const contentType = IMMUTABLE_ASSET_MIME_TYPES[extname(fullPath).toLowerCase()]
    if (!contentType) {
      next()
      return
    }

    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(fullPath)
    } catch {
      cache.delete(fullPath)
      next()
      return
    }
    if (!stat.isFile() || stat.size > IMMUTABLE_ASSET_MAX_BYTES) {
      cache.delete(fullPath)
      next()
      return
    }

    let entry = cache.get(fullPath)
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      let raw: Buffer
      try {
        raw = readFileSync(fullPath)
      } catch {
        cache.delete(fullPath)
        next()
        return
      }
      const stored = (suffix: string) => {
        try { return readFileSync(fullPath + suffix) } catch { return null }
      }
      const compressed = raw.length >= 1024 ? stored('.gz') ?? gzipSync(raw, { level: 6 }) : null
      const gzip = compressed && compressed.length < raw.length ? compressed : null
      const encodedBrotli = stored('.br')
      const brotli = encodedBrotli && encodedBrotli.length < raw.length ? encodedBrotli : null
      const baseTag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`
      entry = {
        raw,
        gzip,
        brotli,
        contentType,
        etagRaw: baseTag,
        etagGzip: gzip ? `${baseTag.slice(0, -1)}-gz"` : baseTag,
        etagBrotli: brotli ? `${baseTag.slice(0, -1)}-br"` : baseTag,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      }
      if (!cache.has(fullPath) && cache.size >= IMMUTABLE_ASSET_CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value
        if (oldestKey !== undefined) cache.delete(oldestKey)
      }
      cache.delete(fullPath)
      cache.set(fullPath, entry)
    } else {
      // Maintain LRU order for hot assets.
      cache.delete(fullPath)
      cache.set(fullPath, entry)
    }

    const encoding = entry.brotli && acceptsEncoding(req.headers['accept-encoding'], 'br') ? 'br'
      : entry.gzip && acceptsGzip(req.headers['accept-encoding']) ? 'gzip' : null
    const responseEtag = encoding === 'br' ? entry.etagBrotli : encoding === 'gzip' ? entry.etagGzip : entry.etagRaw

    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    res.setHeader('ETag', responseEtag)
    appendVaryHeader(res, 'Accept-Encoding')

    if (ifNoneMatchMatches(req, responseEtag)) {
      res.statusCode = 304
      res.end()
      return
    }

    const payload = (encoding === 'br' ? entry.brotli : encoding === 'gzip' ? entry.gzip : entry.raw) ?? entry.raw
    res.setHeader('Content-Type', entry.contentType)
    if (encoding) {
      res.setHeader('Content-Encoding', encoding)
    }
    res.setHeader('Content-Length', String(payload.length))
    res.statusCode = 200
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(payload)
  }
}

export function createServer(options: ServerOptions = {}): ServerInstance {
  const app = express()
  app.disable('x-powered-by')
  app.use(requestPolicy)
  app.use((req: Request, res: Response, next: NextFunction) => {
    gzipCompressionMiddleware(req, res, next)
  })
  const sockets = new Set<() => void>()
  const bridge = createCodexBridgeMiddleware()
  const authSession = options.password ? createAuthSession(options.password) : null

  // 1. Auth middleware (if password is set)
  if (authSession) {
    app.use(authSession.middleware)
    bridge.workspaceRead.setAuthorizer(authSession.isRequestAuthorized)
  }
  app.get('/api/v2/history-cache/access', (req, res) => serveHistoryCacheAccess(req, res, authSession))
  app.get('/api/v2/sidebar', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    const since = typeof req.query.since === 'string' && /^[a-f0-9]{64}$/.test(req.query.since) ? req.query.since : null
    const force = req.query.force === '1'
    try {
      const result = await bridge.sidebarDirectory.read(since, req.query.fresh === '1' || force, force)
      if (result) res.json(result)
      else res.status(503).json({ error: 'Workspace directory unavailable' })
    } catch {
      res.status(503).json({ error: 'Workspace directory unavailable' })
    }
  })

  app.use(bridge.workspaceRead.route)
  // 2. Bridge middleware for /codex-api/*
  app.use(bridge)

  app.use(createLocalFileRouter())

  const hasFrontendAssets = existsSync(spaEntryFile)

  // 8. Static files from Vue build (in-memory cached gzip path for immutable /assets/* first)
  if (hasFrontendAssets) {
    app.use(createImmutableAssetsMiddleware(distDir))
    app.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        const normalized = filePath.replace(/\\/g, '/')
        if (normalized.includes('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        } else if (normalized.endsWith('/index.html')) {
          res.setHeader('Cache-Control', 'no-cache')
        }
      },
    }))
  }

  // 9. SPA fallback
  app.use((_req, res) => {
    if (!hasFrontendAssets) {
      res
        .status(503)
        .type('text/html; charset=utf-8')
        .send(
          renderFrontendMissingHtml('Codex web UI assets are missing.', [
            `Expected: ${spaEntryFile}`,
            'If running from source, build frontend assets with: pnpm run build:frontend',
            'If running with npx, clear the npx cache and reinstall codexapp.',
          ]),
        )
      return
    }

    res.setHeader('Cache-Control', 'no-cache')
    res.sendFile(spaEntryFile, (error) => {
      if (!error) return
      if (!res.headersSent) {
        res.status(404).type('text/html; charset=utf-8').send(renderFrontendMissingHtml('Frontend entry file not found.'))
      }
    })
  })

  return {
    app,
    dispose: () => { for (const close of sockets) close(); sockets.clear(); bridge.workspaceRead.close(); bridge.dispose() },
    attachWebSocket: (server: HttpServer) => {
      if (authSession) {
        const warm = setTimeout(() => void bridge.sidebarDirectory.warm(), 250)
        warm.unref()
        server.once('close', () => clearTimeout(warm))
      }
      sockets.add(attachNotificationsWebSocket(server, bridge.subscribeNotifications, authSession?.isRequestAuthorized))
    },
  }
}
