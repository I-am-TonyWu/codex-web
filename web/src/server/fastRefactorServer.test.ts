import { describe, expect, it } from 'vitest'
import express from 'express'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createImmutableAssetsMiddleware, gzipCompressionMiddleware, acceptsGzip } from './httpServer'
import {
  applyV4aDiff,
  buildSessionFileChangeFallback,
  buildSessionSkillInputsByTurn,
  collectFileChangesForTurns,
  mergeSessionCommandsIntoTurns,
  mergeSessionSkillInputsIntoTurns,
  parseApplyPatchInput,
  readCachedSessionCommandsMergedTurns,
  readCachedSessionFileChangeFallback,
  reverseV4aDiff,
} from './sessionLogParsers'
import { buildIndexedFileEntries, searchComposerFiles, selectTopComposerFiles, invalidateComposerFileIndex } from './composerFileSearch'
import { extractThreadMessageText, searchThreadIndex, type ThreadSearchIndex } from './threadSearch'
import { parseDiffGitLine, parseReviewSnapshotFiles } from './reviewDiffParser'

function listen(app: express.Express): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const server = createServer(app)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({ server, base: `http://127.0.0.1:${addr.port}` })
    })
  })
}

async function rawRequest(base: string, path: string, headers: Record<string, string> = {}, method = 'GET') {
  const res = await fetch(base + path, { method, headers })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, body: buf }
}

describe('1.7.0 refactored backend modules', () => {
  it('compresses large JSON and streamed responses while skipping small payloads and SSE streams', async () => {
    const app = express()
    app.use(gzipCompressionMiddleware)
    const staticDir = await mkdtemp(join(tmpdir(), 'codex-static-gzip-'))
    await writeFile(join(staticDir, 'large-bundle.js'), 'export const data = "' + 'abc12345'.repeat(30000) + '";\n', 'utf8')
    app.use('/assets', express.static(staticDir))
    app.get('/small', (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true }))
    })
    app.get('/large', (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'repeatable-payload-segment' })) }))
    })
    app.get('/stream', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
      res.write('export const a = "' + 'x'.repeat(1200) + '";\n')
      res.end('export const b = 42;\n')
    })
    app.get('/codex-api/events', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream')
      res.end('data: ' + 'y'.repeat(1500) + '\n\n')
    })

    const { server, base } = await listen(app)
    try {
      const small = await rawRequest(base, '/small', { 'Accept-Encoding': 'gzip' })
      expect(small.headers.get('content-encoding')).toBeNull()
      expect(JSON.parse(small.body.toString('utf8'))).toEqual({ ok: true })

      const largeRes = await new Promise<{ encoding: string | undefined; vary: string | undefined; raw: Buffer }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/large', { headers: { 'Accept-Encoding': 'gzip' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({
              encoding: incoming.headers['content-encoding'],
              vary: incoming.headers['vary'],
              raw: Buffer.concat(chunks),
            }))
          }).on('error', reject)
        })
      })
      expect(largeRes.encoding).toBe('gzip')
      expect(largeRes.vary?.toLowerCase()).toContain('accept-encoding')
      const largeDecoded = JSON.parse(gunzipSync(largeRes.raw).toString('utf8')) as { items: Array<{ id: number }> }
      expect(largeDecoded.items).toHaveLength(120)

      const streamed = await new Promise<{ encoding: string | undefined; raw: Buffer }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/stream', { headers: { 'Accept-Encoding': 'gzip' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({
              encoding: incoming.headers['content-encoding'],
              raw: Buffer.concat(chunks),
            }))
          }).on('error', reject)
        })
      })
      expect(streamed.encoding).toBe('gzip')
      expect(gunzipSync(streamed.raw).toString('utf8')).toContain('export const b = 42;')

      const sse = await new Promise<{ encoding: string | undefined; raw: Buffer }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/codex-api/events', { headers: { 'Accept-Encoding': 'gzip' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({
              encoding: incoming.headers['content-encoding'],
              raw: Buffer.concat(chunks),
            }))
          }).on('error', reject)
        })
      })
      expect(sse.encoding).toBeUndefined()
      expect(sse.raw.toString('utf8')).toContain('data: y')

      const staticRes = await new Promise<{ encoding: string | undefined; raw: Buffer }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/assets/large-bundle.js', { headers: { 'Accept-Encoding': 'gzip' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({
              encoding: incoming.headers['content-encoding'],
              raw: Buffer.concat(chunks),
            }))
          }).on('error', reject)
        })
      })
      expect(staticRes.encoding).toBe('gzip')
      const decodedStatic = gunzipSync(staticRes.raw).toString('utf8')
      expect(decodedStatic.length).toBeGreaterThan(200000)
      expect(decodedStatic).toContain('export const data = "')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(staticDir, { recursive: true, force: true })
    }
  })

  it('caches composer file lists per directory and ranks exact basename hits first', async () => {
    invalidateComposerFileIndex()
    let scanCalls = 0
    const listFiles = async () => {
      scanCalls += 1
      return [
        'src/deep/nested/fooHelper.ts',
        'src/alpha.ts',
        'src/app.ts',
        'docs/app.ts',
        'src/appConfig.ts',
      ]
    }

    const r1 = await searchComposerFiles('C:/repo-a', 'app.ts', 2, { listFiles, now: () => 1000 })
    const r2 = await searchComposerFiles('C:/repo-a', 'app', 3, { listFiles, now: () => 2500 })
    expect(scanCalls).toBe(1)
    expect(r1.map((x) => x.path)).toEqual(['docs/app.ts', 'src/app.ts'])
    expect(r2.map((x) => x.path)).toEqual(['docs/app.ts', 'src/app.ts', 'src/appConfig.ts'])

    const entries = buildIndexedFileEntries(['b/zeta.ts', 'a/alpha.ts', 'c/mid.ts'])
    expect(selectTopComposerFiles(entries, '', 2).map((x) => x.path)).toEqual(['a/alpha.ts', 'b/zeta.ts'])
  })

  it('parses session JSONL logs with prefiltering and caches file/command recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-log-parser-'))
    try {
      const logPath = join(dir, 'session.jsonl')
      const lines = [
        JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn-1' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message_delta', delta: 'noise' } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<skill>\n<name>fast</name>\n<path>C:/skills/fast</path>\n</skill>' }],
          },
        }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: JSON.stringify({ cmd: 'cat > out.txt' }) },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call-1', output: 'Process exited with code 0\nWall time: 0.25 seconds\nOutput:\nhi\n' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'apply_patch',
            call_id: 'patch-1',
            status: 'completed',
            input: '*** Begin Patch\n*** Update File: a.txt\n@@ -1,2 +1,2 @@\n line1\n-old\n+new\n*** End Patch',
          },
        }),
      ].join('\n')
      await writeFile(logPath, lines, 'utf8')

      const skills = buildSessionSkillInputsByTurn(lines)
      expect(skills.get('turn-1')).toEqual([{ name: 'fast', path: 'C:/skills/fast' }])

      const mergedTurns = mergeSessionSkillInputsIntoTurns(
        [{ id: 'turn-1', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'go' }] }] }],
        lines,
      )
      expect((mergedTurns[0] as { items: Array<{ content: unknown[] }> }).items[0]!.content).toHaveLength(2)

      const threadPayload = { thread: { turns: [{ id: 'turn-1', items: [{ type: 'agentMessage', text: 'done' }] }] } }
      const fallback1 = buildSessionFileChangeFallback(threadPayload, lines)
      const fallback2 = await readCachedSessionFileChangeFallback(threadPayload, logPath)
      expect(fallback1).toEqual(fallback2)
      expect(fallback1[0]?.fileChanges[0]).toMatchObject({ path: 'a.txt', addedLineCount: 1, removedLineCount: 1 })

      const cmdMerged = await readCachedSessionCommandsMergedTurns(
        [{ id: 'turn-1', items: [{ type: 'userMessage', content: [] }, { type: 'agentMessage', text: 'done' }] }],
        logPath,
      )
      const directMerged = mergeSessionCommandsIntoTurns(
        [{ id: 'turn-1', items: [{ type: 'userMessage', content: [] }, { type: 'agentMessage', text: 'done' }] }],
        lines,
      )
      expect(cmdMerged).toEqual(directMerged)
      expect((cmdMerged[0] as { items: unknown[] }).items).toHaveLength(4)

      const revertInfo = collectFileChangesForTurns(lines, new Set(['turn-1']), dir)
      expect(revertInfo.get('turn-1')?.patchInputs).toHaveLength(1)
      expect(revertInfo.get('turn-1')?.commandFilePaths).toContain(join(dir, 'out.txt'))

      const applied = applyV4aDiff('line1\nold\nline3', '@@ -1,2 +1,2 @@\n line1\n-old\n+new')
      expect(applied).toBe('line1\nnew\nline3')
      expect(reverseV4aDiff(applied!, '@@ -1,2 +1,2 @@\n line1\n-old\n+new')).toBe('line1\nold\nline3')

      const patches = parseApplyPatchInput('*** Begin Patch\r\n*** Add File: b.txt\r\n+one\r\n+two\r\n*** End Patch')
      expect(patches[0]).toMatchObject({ path: 'b.txt', operation: 'add', addedLineCount: 2 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('indexes thread search cleanly and parses review diffs with CRLF/quotes', () => {
    const text = extractThreadMessageText({
      thread: {
        turns: [
          { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Find alpha' }] }, { type: 'agentMessage', text: 'Found beta' }] },
        ],
      },
    })
    expect(text).toBe('Find alpha\nFound beta')
    const index: ThreadSearchIndex = {
      docsById: new Map([
        ['t1', { id: 't1', title: 'Alpha', preview: 'First', messageText: text, lowerTitle: 'alpha', lowerPreview: 'first', lowerMessageText: text.toLowerCase() }],
        ['t2', { id: 't2', title: 'Gamma', preview: 'Other', messageText: '', lowerTitle: 'gamma', lowerPreview: 'other', lowerMessageText: '' }],
      ]),
    }
    expect(searchThreadIndex(index, 'BETA', 10)).toEqual(['t1'])

    const diff = 'diff --git "a/foo bar.ts" "b/foo bar.ts"\r\nindex 111..222 100644\r\n--- "a/foo bar.ts"\r\n+++ "b/foo bar.ts"\r\n@@ -1,2 +1,2 @@\r\n const a = 1\r\n-const b = 2\r\n+const b = 3\r\n'
    const files = parseReviewSnapshotFiles('/repo', diff)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ operation: 'update', addedLineCount: 1, removedLineCount: 1 })
    expect(files[0]!.hunks[0]!.lines.map((l) => l.kind)).toEqual(['hunk', 'context', 'remove', 'add'])
  })

  it('preserves leading a/ and b/ directory segments in diff headers and raw whitespace composer queries', () => {
    expect(parseDiffGitLine('diff --git "a/a/foo bar.ts" "b/a/foo bar.ts"')).toEqual({
      oldPath: 'a/foo bar.ts',
      newPath: 'a/foo bar.ts',
    })
    expect(parseDiffGitLine('diff --git a/b/bar.ts b/b/bar.ts')).toEqual({
      oldPath: 'b/bar.ts',
      newPath: 'b/bar.ts',
    })

    const nestedDiff = [
      'diff --git "a/a/foo.ts" "b/a/foo.ts"',
      'index 111..222 100644',
      '--- "a/a/foo.ts"',
      '+++ "b/a/foo.ts"',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '',
    ].join('\n')
    const nestedFiles = parseReviewSnapshotFiles('/repo', nestedDiff)
    expect(nestedFiles).toHaveLength(1)
    expect(nestedFiles[0]!.path).toBe('a/foo.ts')

    const entries = buildIndexedFileEntries(['src/a b.ts', 'src/ab.ts'])
    expect(selectTopComposerFiles(entries, ' ', 10).map((entry) => entry.path)).toEqual(['src/a b.ts'])
  })

  it('serves immutable /assets/* from in-memory pre-gzipped cache with ETag 304 and safe fallbacks', async () => {
    const rawHttpGet = (base: string, reqPath: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = httpRequest(base + reqPath, { method: 'GET', headers }, (incoming) => {
          const chunks: Buffer[] = []
          incoming.on('data', (c: Buffer) => chunks.push(c))
          incoming.on('end', () => resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks),
          }))
        })
        req.on('error', reject)
        req.end()
      })

    const dir = await mkdtemp(join(tmpdir(), 'cw-assets-'))
    let server: Server | null = null
    try {
      const assetsDir = join(dir, 'assets')
      await mkdir(assetsDir, { recursive: true })
      const assetPath = join(assetsDir, 'app-123.js')
      const bodyV1 = `export const msg = ${JSON.stringify('hello-cache-'.repeat(160))};\n`
      await writeFile(assetPath, bodyV1, 'utf8')
      await writeFile(join(dir, 'secret.js'), 'secret()', 'utf8')

      const app = express()
      app.use(gzipCompressionMiddleware)
      app.use(createImmutableAssetsMiddleware(dir))
      app.use('/assets', express.static(assetsDir))
      app.use((_req, res) => {
        res.status(404).type('text/plain').send('fell-through')
      })

      const started = await listen(app)
      server = started.server

      const gzRes = await rawHttpGet(started.base, '/assets/app-123.js', { 'Accept-Encoding': 'gzip' })
      expect(gzRes.status).toBe(200)
      expect(gzRes.headers['content-encoding']).toBe('gzip')
      expect(gzRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
      expect(String(gzRes.headers['vary'] ?? '').toLowerCase()).toContain('accept-encoding')
      expect(gunzipSync(gzRes.body).toString('utf8')).toBe(bodyV1)

      const etag = String(gzRes.headers['etag'] ?? '')
      expect(etag.length).toBeGreaterThan(2)

      const notModRes = await rawHttpGet(started.base, '/assets/app-123.js', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag,
      })
      expect(notModRes.status).toBe(304)
      expect(notModRes.body.length).toBe(0)

      const rawRes = await rawHttpGet(started.base, '/assets/app-123.js', { 'Accept-Encoding': 'identity' })
      expect(rawRes.status).toBe(200)
      expect(rawRes.headers['content-encoding']).toBeUndefined()
      expect(rawRes.body.toString('utf8')).toBe(bodyV1)

      // Accept-Encoding quality weight negotiation: gzip;q=0 must NOT return gzip or match -gz ETag
      expect(acceptsGzip('gzip;q=0, identity;q=1')).toBe(false)
      expect(acceptsGzip('gzip;q=0.000, *;q=1')).toBe(false)
      expect(acceptsGzip('*;q=0')).toBe(false)
      expect(acceptsGzip('gzip;q=0.5, identity;q=1')).toBe(true)

      const qZeroRes = await rawHttpGet(started.base, '/assets/app-123.js', {
        'Accept-Encoding': 'gzip;q=0, identity;q=1',
        'If-None-Match': etag,
      })
      expect(qZeroRes.status).toBe(200)
      expect(qZeroRes.headers['content-encoding']).toBeUndefined()
      expect(qZeroRes.body.toString('utf8')).toBe(bodyV1)

      const headReq = new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = httpRequest(started.base + '/assets/app-123.js', {
          method: 'HEAD',
          headers: { 'Accept-Encoding': 'gzip;q=0, identity;q=1' },
        }, (incoming) => {
          const chunks: Buffer[] = []
          incoming.on('data', (c: Buffer) => chunks.push(c))
          incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        req.end()
      })
      const headRes = await headReq
      expect(headRes.status).toBe(200)
      expect(headRes.headers['content-encoding']).toBeUndefined()
      expect(headRes.body.length).toBe(0)

      const rangeRes = await rawHttpGet(started.base, '/assets/app-123.js', {
        'Accept-Encoding': 'gzip',
        'Range': 'bytes=0-15',
      })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers['content-encoding']).toBeUndefined()
      expect(rangeRes.body.toString('utf8')).toBe(bodyV1.slice(0, 16))

      const traversalRes = await rawHttpGet(started.base, '/assets/..%2Fsecret.js', { 'Accept-Encoding': 'gzip' })
      expect(traversalRes.status).toBe(404)
      expect(traversalRes.body.toString('utf8')).toBe('fell-through')

      const bodyV2 = `export const msg = ${JSON.stringify('updated-cache-'.repeat(170))};\n`
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
      await writeFile(assetPath, bodyV2, 'utf8')
      const updatedRes = await rawHttpGet(started.base, '/assets/app-123.js', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag,
      })
      expect(updatedRes.status).toBe(200)
      expect(gunzipSync(updatedRes.body).toString('utf8')).toBe(bodyV2)
    } finally {
      await new Promise<void>((resolveClose) => (server ? server.close(() => resolveClose()) : resolveClose()))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('respects Accept-Encoding: gzip;q=0 on dynamic middleware while skipping Range and SSE', async () => {
    const app = express()
    app.use(gzipCompressionMiddleware)
    app.get('/large', (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'repeatable-payload-segment' })) }))
    })
    app.get('/ranged', (_req, res) => {
      res.status(206).setHeader('Content-Type', 'text/plain').setHeader('Content-Range', 'bytes 0-11/2000')
      res.end('hello-ranged')
    })
    app.get('/codex-api/events', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream')
      res.end('data: ' + 'z'.repeat(1500) + '\n\n')
    })

    const { server, base } = await listen(app)
    try {
      const q0 = await new Promise<{ encoding: string | undefined; raw: Buffer }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/large', { headers: { 'Accept-Encoding': 'gzip;q=0, identity;q=1' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({ encoding: incoming.headers['content-encoding'], raw: Buffer.concat(chunks) }))
          }).on('error', reject)
        })
      })
      expect(q0.encoding).toBeUndefined()
      expect((JSON.parse(q0.raw.toString('utf8')) as { items: unknown[] }).items).toHaveLength(120)

      const ranged = await new Promise<{ status: number; encoding: string | undefined; text: string }>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get(base + '/ranged', { headers: { 'Accept-Encoding': 'gzip', 'Range': 'bytes=0-11' } }, (incoming) => {
            const chunks: Buffer[] = []
            incoming.on('data', (c: Buffer) => chunks.push(c))
            incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, encoding: incoming.headers['content-encoding'], text: Buffer.concat(chunks).toString('utf8') }))
          }).on('error', reject)
        })
      })
      expect(ranged.status).toBe(206)
      expect(ranged.encoding).toBeUndefined()
      expect(ranged.text).toBe('hello-ranged')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
