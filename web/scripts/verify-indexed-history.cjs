const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { mkdir, mkdtemp, readFile, writeFile, appendFile } = require('node:fs/promises')
const { createServer } = require('node:net')
const { join, resolve } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { chromium } = require('playwright')
const { request: httpRequest } = require('node:http')
const { randomBytes } = require('node:crypto')

const LATEST = 'Latest benchmark response 1999'
const UPDATED = 'Updated answer received after the device cache was saved'
const FIXTURE_PASSWORD = 'history-cache-fixture-password'
const LATENCY = 250
const DOWNLOAD = 625000

function median(values) {
  return Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)])
}

async function getStoredPages(page) {
  return await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('codex-web-history-v1', 1)
    request.onerror = () => reject(request.error)
    request.onupgradeneeded = () => request.transaction.abort()
    request.onsuccess = () => {
      const db = request.result
      const transaction = db.transaction('pages')
      const rows = transaction.objectStore('pages').getAll()
      rows.onsuccess = () => resolve(rows.result.map(row => ({
        encrypted: row.data instanceof ArrayBuffer && row.iv?.byteLength === 12,
        visibleKeys: Object.keys(row).sort(),
      })))
      transaction.oncomplete = () => db.close()
    }
  }))
}

async function verifyDeviceCache(base, output, rollout, replacement) {
  const profile = await mkdtemp(join(output, 'browser-'))
  const launch = () => chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true,
    viewport: { width: 1366, height: 800 }, locale: 'en-US', serviceWorkers: 'block' })
  let context
  let page
  const directLink = base + '/t/fixture-1'
  const open = async () => {
    context = await launch()
    page = context.pages()[0] ?? await context.newPage()
    await page.addInitScript(() => localStorage.setItem('codex-web-local.ui-language.v1', 'en'))
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: LATENCY,
      downloadThroughput: DOWNLOAD, uploadThroughput: 250000 })
  }

  async function measure(expectedPath, navigation = () => page.goto(directLink, { waitUntil: 'commit' })) {
    const target = page.getByText(LATEST, { exact: true })
    const history = page.waitForResponse(response => {
      if (!response.url().endsWith('/codex-api/rpc') || response.request().method() !== 'POST') return false
      const body = response.request().postDataJSON()
      return body.method === 'thread/read' && body.params?.includeTurns === true
    }, { timeout: 30000 })
    const start = performance.now()
    await navigation()
    await target.first().waitFor()
    const visibleMs = performance.now() - start
    const response = await history
    assert.equal(response.headers()['server-timing'], expectedPath)
    await page.locator('.conversation-list').getByText(LATEST, { exact: true }).waitFor()
    return { visibleMs: Math.round(visibleMs), confirmedMs: Math.round(performance.now() - start),
      responseBytes: Buffer.byteLength(await response.text()) }
  }

  async function settings() {
    await page.locator('.sidebar-settings-button').click()
  }

  async function remoteAuthCheck() {
    const origin = new URL(base)
    function request(path, method, body, cookie, edgeSubject) {
      return new Promise((resolve, reject) => {
        const headers = { Host: 'remote-cache-fixture.invalid', Origin: 'https://remote-cache-fixture.invalid',
          'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' }
        if (cookie) headers.Cookie = cookie
        if (edgeSubject) headers['Cf-Access-Jwt-Assertion'] = 'header.' +
          Buffer.from(JSON.stringify({ iss: 'https://fixture.cloudflareaccess.com', sub: edgeSubject })).toString('base64url') + '.signature'
        const call = httpRequest({ hostname: origin.hostname, port: origin.port, path, method, headers }, response => {
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers,
            body: Buffer.concat(chunks).toString() }))
        })
        call.on('error', reject)
        call.end(body)
      })
    }
    assert.equal((await request('/api/v2/history-cache/access', 'GET')).status, 401)
    assert.equal((await request('/api/v2/sidebar', 'GET')).status, 401)
    const login = await request('/auth/login', 'POST', JSON.stringify({ password: FIXTURE_PASSWORD }))
    assert.equal(login.status, 200)
    const cookie = login.headers['set-cookie'][0].split(';', 1)[0]
    const first = await request('/api/v2/history-cache/access', 'GET', undefined, cookie, 'person-1')
    const same = await request('/api/v2/history-cache/access', 'GET', undefined, cookie, 'person-1')
    const other = await request('/api/v2/history-cache/access', 'GET', undefined, cookie, 'person-2')
    assert.equal(first.status, 200)
    assert.match(first.headers['cache-control'], /no-store/)
    assert.equal(JSON.parse(first.body).key, JSON.parse(same.body).key)
    assert.notEqual(JSON.parse(first.body).key, JSON.parse(other.body).key)
    const sidebar = await request('/api/v2/sidebar', 'GET', undefined, cookie)
    assert.equal(sidebar.status, 200)
    assert.match(sidebar.headers['cache-control'], /private, no-store/)
    const directory = JSON.parse(sidebar.body)
    assert.ok(directory.data.threads.some(thread => thread.id === 'fixture-1'))
    const unchanged = await request('/api/v2/sidebar?since=' + directory.revision, 'GET', undefined, cookie)
    assert.equal(JSON.parse(unchanged.body).kind, 'unchanged')
  }

  try {
    await remoteAuthCheck()
    await open()
    const firstOpen = await measure('history-index')
    const uncached = []
    for (let i = 0; i < 5; i++) uncached.push(await measure('history-index', () => page.reload({ waitUntil: 'commit' })))
    assert.equal(await page.evaluate(async () => (await indexedDB.databases()).some(db => db.name === 'codex-web-history-v1')), false)
    await context.close()
    await open()
    const reopenWithoutCache = await measure('history-index')
    await settings()
    const toggle = page.getByRole('switch', { name: 'Cache history on this device' })
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await toggle.click()
    await page.waitForFunction(() => Boolean(localStorage.getItem('codex-web-local.cache-history.v1')))
    for (let i = 0; i < 40; i++) {
      if ((await getStoredPages(page)).length > 0) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const stored = await getStoredPages(page)
    assert.ok(stored.length > 0)
    assert.ok(stored.every(row => row.encrypted && row.visibleKeys.join(',') === 'data,id,iv,savedAt'))
    await page.waitForFunction(() => Boolean(localStorage.getItem('codex-web-local.history-revisions.v1')))

    const warm = []
    for (let i = 0; i < 5; i++) warm.push(await measure('history-cache-validated', () => page.reload({ waitUntil: 'commit' })))
    await context.close()
    await open()
    const reopen = await measure('history-cache-validated')

    const earlier = '?threadId=fixture-1&beforeTurnId=turn-1990&view=conversation&historyRevision='
    const pageResponse = await fetch(base + '/codex-api/thread-turn-page' + earlier)
    const earlierPage = await pageResponse.json()
    assert.equal(earlierPage.startTurnIndex, 1980)
    assert.equal((await (await fetch(base + '/codex-api/thread-turn-page' + earlier + earlierPage.historyRevision)).json()).historyNotModified, true)

    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('codex-web-history-v1', 1)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const database = request.result
        const transaction = database.transaction('pages', 'readwrite')
        transaction.objectStore('pages').clear()
        transaction.oncomplete = () => { database.close(); resolve() }
        transaction.onabort = () => { database.close(); reject(transaction.error) }
      }
    }))
    const withoutLocalPage = page.waitForResponse(response => response.headers()['server-timing'] === 'history-index')
    await page.reload({ waitUntil: 'commit' })
    await page.locator('.conversation-list').getByText(LATEST, { exact: true }).waitFor()
    assert.equal((await withoutLocalPage).ok(), true)

    await writeFile(replacement, UPDATED)
    await appendFile(rollout, 'New event cleared the indexed revision\n')
    const refreshed = page.waitForResponse(response => response.headers()['server-timing'] === 'history-app-server')
    await page.reload({ waitUntil: 'commit' })
    await page.locator('.conversation-list').getByText(UPDATED, { exact: true }).waitFor()
    assert.equal((await refreshed).ok(), true)
    await settings()
    await page.getByRole('button', { name: 'Clear history cache' }).click()
    await page.getByText('History cache cleared', { exact: true }).waitFor()
    assert.equal((await getStoredPages(page)).length, 0)
    await page.getByRole('switch', { name: 'Cache history on this device' }).click()
    await page.waitForFunction(() => !localStorage.getItem('codex-web-local.cache-history.v1'))
    console.log(JSON.stringify({
      simulatedLatencyMs: LATENCY, downloadMbps: DOWNLOAD * 8 / 1000000,
      firstOpen, reloadWithoutCache: {
        visibleMs: median(uncached.map(row => row.visibleMs)), confirmedMs: median(uncached.map(row => row.confirmedMs)),
        responseBytes: median(uncached.map(row => row.responseBytes)),
      },
      reloadWithCache: {
        visibleMs: median(warm.map(row => row.visibleMs)), confirmedMs: median(warm.map(row => row.confirmedMs)),
        responseBytes: median(warm.map(row => row.responseBytes)),
      },
      reopenWithoutCache, reopen, encryptedAtRest: true, updateVerified: true, cleared: true, missingLocalPageRecovered: true, samples: 5,
    }))
  } finally {
    await context?.close()
  }
}

async function main() {
  const output = resolve(process.argv[2] || '../artifacts/indexed-history-smoke')
  await mkdir(output, { recursive: true })
  const home = await mkdtemp(join(output, 'home-'))
  const rollout = join(home, 'fixture.jsonl')
  const replacement = join(home, 'replacement.txt')
  const testCache = process.argv.includes('--cache')
  const largePages = process.argv.includes('--large')
    ? Array.from({ length: 8 }, () => randomBytes(44 * 1024).toString('base64')) : []
  const commandOutput = 'Preserved command output. '.repeat(1000)
  const fixture = join(output, 'fixture.cjs')
  const fixtureExe = join(output, 'fixture.exe')
  const source = await readFile(join(__dirname, 'workspace-benchmark-fixture.cjs'), 'utf8')
  await writeFile(fixture, source.replace("const fixture = threads[0]", `const fixture = threads[0]
    fixture.path = ${JSON.stringify(rollout)}
    fixture.historyMode = 'paginated'`).replace('const write = message', `
    fixture.turns.at(-1).items.splice(1, 0, {
      id: 'fixture-command', type: 'commandExecution', command: 'echo fixture',
      aggregatedOutput: ${JSON.stringify(commandOutput)}, status: 'completed', exitCode: 0
    })
    const extraHistory = ${JSON.stringify(largePages)}
    extraHistory.forEach((text, index) => { fixture.turns[1991 + index].items.at(-1).text += '\\n\\n' + text })
    const write = message`).replace('result = { thread: { ...thread, turns: params.includeTurns', `
    if (thread === fixture && require('node:fs').existsSync(${JSON.stringify(replacement)})) {
      thread.turns.at(-1).items.at(-1).text = require('node:fs').readFileSync(${JSON.stringify(replacement)}, 'utf8')
    }
    result = { thread: { ...thread, turns: params.includeTurns`))
  const sea = join(output, 'sea.json')
  execFileSync(process.execPath, ['--check', fixture], { stdio: 'inherit', windowsHide: true })
  await writeFile(sea, JSON.stringify({ main: fixture, output: fixtureExe, disableExperimentalSEAWarning: true }))
  execFileSync(process.execPath, ['--build-sea=' + sea], { stdio: 'inherit', windowsHide: true })

  const state = new DatabaseSync(join(home, 'state_5.sqlite'))
  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  const lines = []
  let offset = 0
  try {
    state.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT)')
    state.prepare('INSERT INTO threads VALUES (?, ?)').run('fixture-1', rollout)
    history.exec(`
      CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);
      CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
        error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
        rollout_byte_offset INTEGER, rollout_end_byte_offset INTEGER);
      CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT,
        item_json TEXT, rollout_ordinal INTEGER);
      CREATE INDEX turns_by_thread ON thread_turns(thread_id, rollout_ordinal);
      CREATE INDEX items_by_turn ON thread_items(thread_id, turn_id, rollout_ordinal);
    `)
    const insertTurn = history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insertItem = history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?)')
    history.exec('BEGIN')
    for (let index = 0; index < 2000; index++) {
      const turnId = 'turn-' + index
      const line = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }) + '\n'
      lines.push(line)
      const next = offset + Buffer.byteLength(line)
      insertTurn.run('fixture-1', turnId, index, 'completed', null, null, null, null, offset, next)
      offset = next
      const items = [
        { id: 'user-' + index, type: 'userMessage', content: [{ type: 'text', text: 'Fixture request ' + index }] },
        { id: 'answer-' + index, type: 'agentMessage', text: index === 1999 ? LATEST : 'Fixture answer ' + index +
          (largePages[index - 1991] ? '\n\n' + largePages[index - 1991] : '') },
      ]
      if (index === 1999) items.splice(1, 0, {
        id: 'fixture-command', type: 'commandExecution', command: 'echo fixture',
        aggregatedOutput: commandOutput, status: 'completed', exitCode: 0,
      })
      items.forEach((item, position) => insertItem.run('fixture-1', turnId, item.id, item.type, JSON.stringify(item), position))
    }
    history.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run('fixture-1', offset)
    history.exec('COMMIT')
  } finally {
    state.close()
    history.close()
  }
  await writeFile(rollout, lines.join(''))

  const reservation = createServer()
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const base = 'http://127.0.0.1:' + port
  const service = spawn(process.execPath, [resolve('dist-cli/index.js'), '--port', String(port),
    ...(testCache ? ['--password', FIXTURE_PASSWORD] : ['--no-password']), '--no-open', '--no-tunnel', '--no-login', '--no-memories'], {
    cwd: home, windowsHide: true, env: { ...process.env, CODEX_HOME: home, CODEXUI_CODEX_COMMAND: fixtureExe },
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  let browser
  try {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await fetch(base + '/codex-api/health').then(response => response.ok).catch(() => false)) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const latest = () => fetch(base + '/codex-api/rpc', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'thread/read', params: { threadId: 'fixture-1', includeTurns: true }, conversationView: 'paged' }),
    })
    const response = await latest()
    assert.equal(response.headers.get('server-timing'), 'history-index')
    const responseBody = await response.text()
    const { result } = JSON.parse(responseBody)
    if (largePages.length) {
      assert.ok(Buffer.byteLength(responseBody) < 100 * 1024)
      assert.ok(result.threadTurnStartIndex > 1990 && result.threadTurnStartIndex < 1999)
      const older = await fetch(base + '/codex-api/thread-turn-page?threadId=fixture-1&view=conversation&beforeTurnId=' +
        result.thread.turns[0].id)
      const page = await older.json()
      assert.equal(page.result.thread.turns.at(-1).id, 'turn-' + (result.threadTurnStartIndex - 1))
    } else {
      assert.equal(result.threadTurnStartIndex, 1990)
    }
    assert.equal(result.thread.turns.at(-1).id, 'turn-1999')
    const command = result.thread.turns.at(-1).items.find(item => item.id === 'fixture-command')
    assert.equal(command.detailsDeferred, true)
    assert.equal(command.aggregatedOutput, '')
    const earlier = await fetch(base + '/codex-api/thread-turn-page?threadId=fixture-1&beforeTurnId=turn-1990&view=conversation')
    assert.equal(earlier.headers.get('server-timing'), 'history-index')
    const earlierPage = await earlier.json()
    assert.equal(earlierPage.startTurnIndex, 1980)
    assert.equal(earlierPage.result.thread.turns.at(-1).id, 'turn-1989')

    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.goto(base + '/t/fixture-1')
    await page.getByText('Latest benchmark response 1999', { exact: true }).waitFor()
    await page.locator('.activity-group > summary').last().click()
    await page.locator('.activity-command > summary').last().click()
    const outputBlock = page.locator('.activity-output').filter({ hasText: /^Preserved command output/ }).last()
    await outputBlock.waitFor()
    const visibleOutput = await outputBlock.textContent()
    assert.equal(visibleOutput, commandOutput)
    await page.close()

    if (testCache) {
      await verifyDeviceCache(base, output, rollout, replacement)
      return
    }

    await appendFile(rollout, 'Index is now stale\n')
    const fallback = await latest()
    assert.equal(fallback.headers.get('server-timing'), 'history-app-server')
    assert.equal((await fallback.json()).result.thread.turns.at(-1).id, 'turn-1999')
    console.log('Verified index reads, older history, lazy command output and stale-index fallback.')
  } finally {
    await browser?.close()
    service.kill()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
