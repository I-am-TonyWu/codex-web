const fs = require('node:fs/promises')
const { spawn, execFileSync } = require('node:child_process')
const { createServer } = require('node:net')
const { resolve, join } = require('node:path')
const { gzipSync } = require('node:zlib')
const { chromium } = require('playwright')

const root = resolve(__dirname, '..')
const baseline = resolve(process.argv[2] || join(root, '../../codex-web-1.9.0-dot/web'))
const output = resolve(process.argv[3] || join(root, '../artifacts/benchmark'))
const samples = Number(process.argv[4] || 30)
const backendOnly = process.argv.includes('--backend-only')
const children = []

async function availablePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function start(version, directory, fixture) {
  const port = await availablePort()
  const home = await fs.mkdtemp(join(output, 'codex-home-' + version + '-'))
  const child = spawn(process.execPath, ['--require', join(output, 'request-timing.cjs'), join(directory, 'dist-cli/index.js'), '--port', String(port),
    '--no-password', '--no-open', '--no-tunnel', '--no-login', '--no-memories'], {
    cwd: home, windowsHide: true, env: {
      ...process.env, CODEX_HOME: home, CODEXUI_CODEX_COMMAND: fixture,
      CODEX_WEB_DESKTOP_HOST_TOKEN: '',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let log = ''
  child.stdout.on('data', chunk => { log = (log + chunk).slice(-4096) })
  child.stderr.on('data', chunk => { log = (log + chunk).slice(-4096) })
  const base = 'http://127.0.0.1:' + port
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw Error('Fixture server exited: ' + log)
    if (await fetch(base).then(response => response.ok).catch(() => false)) return base
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw Error('Fixture server could not start: ' + log)
}

async function entryBytes(directory) {
  const html = await fs.readFile(join(directory, 'dist/index.html'), 'utf8')
  const assets = [...html.matchAll(/(?:href|src)="(\/assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
  const inline = [...html.matchAll(/<(?:style|script)>([\s\S]*?)<\/(?:style|script)>/g)]
    .reduce((sum, [, body]) => sum + gzipSync(body).length, 0)
  return (await Promise.all(assets.map(async asset => gzipSync(await fs.readFile(join(directory, 'dist', asset))).length)))
    .reduce((sum, bytes) => sum + bytes, inline)
}

const percentile = (values, fraction) => Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] * 10) / 10
const summary = values => ({ p75: percentile(values, .75), p95: percentile(values, .95), samples: values })

async function runBrowser(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 120,
      downloadThroughput: 10_000_000 / 8, uploadThroughput: 2_000_000 / 8 })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(base, { waitUntil: 'commit' })
    await page.getByText('Benchmark task 00001', { exact: true }).first().waitFor({ timeout: 20_000 })
    await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(field => !field.disabled && field.getClientRects().length))
    const first = await page.evaluate(() => performance.now())
    await page.evaluate(() => {
      let clickedAt = 0
      const watcher = new MutationObserver(() => {
        if (!clickedAt || !document.body.textContent.includes('Latest benchmark response 1999')) return
        watcher.disconnect()
        requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('benchmark-history-painted', {
          startTime: performance.now() - clickedAt,
        })))
      })
      document.addEventListener('click', () => {
        clickedAt = performance.now()
        watcher.observe(document.body, { childList: true, subtree: true, characterData: true })
      }, { once: true, capture: true })
    })
    await page.getByText('Benchmark task 00001', { exact: true }).first().click()
    await page.getByText('Latest benchmark response 1999', { exact: true }).first().waitFor({ timeout: 20_000 })
    await page.waitForFunction(() => performance.getEntriesByName('benchmark-history-painted').length > 0, null, { timeout: 20_000 })
    const history = await page.evaluate(() => performance.getEntriesByName('benchmark-history-painted')[0].startTime)
    return { first, history }
  } finally { await context.close() }
}

async function runBackend(base, native) {
  const rpc = async (method, params) => fetch(base + '/codex-api/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }),
  })
  const measure = async request => {
    const start = performance.now()
    const response = await request()
    const body = await response.json()
    if (!response.ok || body.error) throw new Error('Read benchmark endpoint failed: ' + response.status)
    const timing = /(?:^|,\s*)request;dur=([\d.]+)/.exec(response.headers.get('server-timing') || '')
    if (!timing) throw new Error('Missing server processing timer')
    return { roundTrip: performance.now() - start, server: Number(timing[1]) }
  }
  const list = native ? [await measure(() => fetch(base + '/api/v2/bootstrap'))] : await Promise.all([
    measure(() => rpc('thread/list', { cursor: null, limit: 40, sortKey: 'updated_at' })),
    measure(() => fetch(base + '/codex-api/workspace-roots-state')),
  ])
  const history = await measure(() => native ? fetch(base + '/api/v2/threads/fixture-1/history') : rpc('thread/read', { threadId: 'fixture-1', includeTurns: true }))
  return {
    list: Math.max(...list.map(row => row.roundTrip)), history: history.roundTrip,
    listServer: Math.max(...list.map(row => row.server)), historyServer: history.server,
  }
}

async function smoke(browser, base) {
  for (const width of [1366, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
    try {
      const page = await context.newPage()
      await page.goto(base + '/t/fixture-1')
      await page.waitForURL('**/#/thread/fixture-1')
      await page.getByText('Latest benchmark response 1999', { exact: true }).waitFor()
      const toolbar = page.locator('.content-header')
      await page.goto(base + '/full.html#/thread/fixture-1')
      await page.waitForURL('**/#/thread/fixture-1')
      await toolbar.waitFor()
    } finally { await context.close() }
  }
}

async function main() {
  await fs.mkdir(output, { recursive: true })
  const fixture = join(output, 'codex-benchmark-fixture.exe')
  const sea = join(output, 'sea.json')
  await fs.writeFile(sea, JSON.stringify({ main: join(__dirname, 'workspace-benchmark-fixture.cjs'), output: fixture, disableExperimentalSEAWarning: true }))
  await fs.writeFile(join(output, 'request-timing.cjs'), `
    const { Server } = require('node:http')
    const emit = Server.prototype.emit
    Server.prototype.emit = function (name, request, response) {
      if (name === 'request') {
        const start = performance.now()
        const writeHead = response.writeHead
        response.writeHead = function (...args) {
          const previous = this.getHeader('Server-Timing')
          const timing = 'request;dur=' + (performance.now() - start).toFixed(3)
          this.setHeader('Server-Timing', previous ? previous + ', ' + timing : timing)
          return writeHead.apply(this, args)
        }
      }
      return emit.apply(this, arguments)
    }
  `)
  execFileSync(process.execPath, ['--build-sea=' + sea], { stdio: 'inherit', windowsHide: true })
  const results = []
  const browser = backendOnly ? null : await chromium.launch({ channel: 'chrome', headless: true })
  try {
    for (const [version, directory, native] of [['1.9.0', baseline, false], ['2.0.0', root, true]]) {
      const base = await start(version, directory, fixture)
      const rows = []
      const backend = []
      if (backendOnly) for (let i = 0; i < 8; i++) await runBackend(base, native)
      for (let sample = 0; sample < samples; sample++) {
        if (browser) rows.push(await runBrowser(browser, base))
        backend.push(await runBackend(base, native))
        if (!backendOnly && ((sample + 1) % 5 === 0 || sample === 0)) console.log(version, 'sample', sample + 1, rows.at(-1))
      }
      if (native && browser) await smoke(browser, base)
      results.push({ version, gzipEntryBytes: await entryBytes(directory),
        ...(backendOnly ? {} : { firstUsableMs: summary(rows.map(row => row.first)), historyVisibleMs: summary(rows.map(row => row.history)) }),
        backendListMs: summary(backend.map(row => row.list)), backendHistoryMs: summary(backend.map(row => row.history)),
        serverListMs: summary(backend.map(row => row.listServer)), serverHistoryMs: summary(backend.map(row => row.historyServer)) })
      await fs.writeFile(join(output, 'results.json'), JSON.stringify({ fixture: '10,000 threads and 2,000 turns; synthetic App Server',
        timing: 'History starts at the browser click event and ends after the latest message is rendered; both versions run in their main workbench',
        browserNetwork: '1366x900, 120ms / 10 Mbps down / 2 Mbps up, 4x CPU throttle, fresh browser contexts', results }, null, 2))
    }
  } finally { await browser?.close() }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 }).finally(() => {
  for (const child of children) child.kill()
})
