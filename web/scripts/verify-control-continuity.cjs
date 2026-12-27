const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { mkdir, mkdtemp, readFile, writeFile } = require('node:fs/promises')
const { createServer } = require('node:net')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium, expect } = require('playwright/test')

const threadId = 'fixture-1'
const modeKey = 'codex-web-local.in-progress-send-mode.v1'
const conflict = /此对话由另一个网页控制/
const output = resolve(process.argv[2] || '../artifacts/control-continuity')
const build = resolve(process.argv[3] || '.')
const baseline = process.argv.includes('--baseline')

async function main() {
  await mkdir(output, { recursive: true })
  const home = await mkdtemp(join(output, 'home-'))
  const appServer = join(home, 'fixture.exe')
  const calls = join(home, 'writes.jsonl')
  const fixture = join(home, 'fixture.cjs')
  const source = await readFile(join(__dirname, 'workspace-benchmark-fixture.cjs'), 'utf8')
  await writeFile(fixture, source.replaceAll('\r\n', '\n')
    .replace('}, 350)', '}, 180_000)')
    .replace("    case 'turn/start': {", `    case 'turn/start': {
      require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ method }) + '\\n')`)
    .replace("    case 'thread/loaded/list':", `    case 'turn/steer': {
      const turn = thread.turns.at(-1)
      if (turn.id !== params.expectedTurnId || turn.status !== 'inProgress') throw Error('unexpected turn')
      const text = params.input.map(item => item.text).join('')
      require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ method, text, turnId: turn.id }) + '\\n')
      turn.items.push({ id: 'steered-' + turn.items.length, type: 'userMessage', content: params.input })
      result = { turnId: turn.id }
      break
    }
    case 'thread/loaded/list':`))
  const sea = join(home, 'sea.json')
  await writeFile(sea, JSON.stringify({ main: fixture, output: appServer, disableExperimentalSEAWarning: true }))
  execFileSync(process.execPath, ['--build-sea=' + sea], { windowsHide: true, stdio: 'ignore' })
  const portReservation = createServer()
  await new Promise(ok => portReservation.listen(0, '127.0.0.1', ok))
  const port = portReservation.address().port
  await new Promise(ok => portReservation.close(ok))
  const base = 'http://127.0.0.1:' + port
  const service = spawn(process.execPath, [join(build, 'dist-cli/index.js'), '--port', String(port), '--no-password',
    '--no-open', '--no-tunnel', '--no-login', '--no-memories'], {
    cwd: home, windowsHide: true, env: { ...process.env, CODEX_HOME: home, CODEXUI_CODEX_COMMAND: appServer },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serviceLog = ''
  for (const stream of [service.stdout, service.stderr]) stream.on('data', part => { serviceLog = (serviceLog + part).slice(-5000) })
  let browser
  try {
    let ready = false
    for (let i = 0; i < 60 && !ready; i++) {
      ready = await fetch(base + '/codex-api/health').then(r => r.ok).catch(() => false)
      if (!ready) await delay(100)
    }
    assert.ok(ready, serviceLog)
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const context = await browser.newContext({ viewport: { width: 1366, height: 850 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    const controls = []
    let registrations = 0
    page.on('response', async response => {
      const path = new URL(response.url()).pathname
      if (path === '/codex-api/control/register' && response.ok()) registrations++
      if (path !== '/codex-api/control/state') return
      const state = (await response.json().catch(() => null))?.data
      if (state?.threadId === threadId) controls.push({ owner: state.owner?.id, proof: Boolean(state.proof), turn: state.turnId, activity: state.activity })
    })
    const url = base + '/t/' + threadId
    await page.addInitScript(key => localStorage.setItem(key, sessionStorage.getItem('fixture-mode') || 'steer'), modeKey)
    const waitHistory = tab => tab.getByText('Latest benchmark response 1999', { exact: true }).first().waitFor()
    const journal = async () => (await readFile(calls, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const submit = async (tab, message) => {
      const field = tab.locator('textarea.thread-composer-input').first()
      await field.fill(message)
      await field.press('Enter')
    }
    async function toggleMode(mode) {
      await page.locator('.sidebar-settings-button').click()
      await page.getByRole('button', { name: /When busy, send as/ }).click()
      await page.locator('.sidebar-settings-button').click()
      await page.evaluate(mode => sessionStorage.setItem('fixture-mode', mode), mode)
    }
    await page.goto(url)
    await waitHistory(page)
    await submit(page, 'start-control-fixture')
    await expect.poll(async () => (await journal()).length, { timeout: 10000 }).toBe(1)
    await expect.poll(() => controls.find(state => state.turn)?.turn).toMatch(/^local-turn-/)
    const active = controls.find(state => state.turn).turn
    await submit(page, 'same-tab-before-expiry')
    await expect.poll(async () => (await journal()).at(-1)?.text).toBe('same-tab-before-expiry')
    console.log('Same-tab immediate steer reached the original turn')
    await toggleMode('queue')
    const blockHeartbeat = route => route.abort()
    await page.route('**/codex-api/control/heartbeat', blockHeartbeat)
    await page.waitForTimeout(31_000)
    const saved = baseline ? null : page.waitForResponse(r => r.url().endsWith('/codex-api/thread-queue-state') && r.request().method() === 'PUT' && r.ok())
    await submit(page, 'same-tab-queue-after-gap')
    if (baseline) {
      await expect(page.getByText('same-tab-queue-after-gap', { exact: true }).first()).toBeVisible()
      await page.getByRole('button', { name: 'Steer', exact: true }).click()
      await expect(page.getByText(conflict).first()).toBeVisible()
      console.log('Reproduced: same document, expired lease, no other tab, queue error blamed another webpage')
    } else {
      await saved
      await expect(page.getByText('same-tab-queue-after-gap', { exact: true }).first()).toBeVisible()
    }
    assert.equal((await journal()).length, 2, 'queueing never immediately starts or steers a turn')
    await page.unroute('**/codex-api/control/heartbeat', blockHeartbeat)
    if (!baseline) {
      await page.getByRole('button', { name: 'Steer', exact: true }).click()
      await expect.poll(async () => (await journal()).filter(item => item.text === 'same-tab-queue-after-gap').length).toBe(1)
      await expect(page.getByRole('button', { name: 'Steer', exact: true })).toHaveCount(0)
    }
    await toggleMode('steer')
    if (baseline) {
      await submit(page, 'same-tab-before-reload')
      await expect.poll(async () => (await journal()).at(-1)?.text).toBe('same-tab-before-reload')
    }
    await page.reload()
    await waitHistory(page)
    if (baseline) {
      await expect(page.locator('.control-bar')).toContainText(/其他.*网页控制/)
      await submit(page, 'same-tab-after-refresh')
      await expect(page.locator('.thread-composer-submit')).toBeDisabled()
      await expect(page.locator('textarea.thread-composer-input').first()).toHaveValue('same-tab-after-refresh')
      assert.equal((await journal()).length, 3)
      assert.equal(registrations, 2)
      console.log('Reproduced: reload registered a new client and made the same tab read-only')
      return
    }
    await expect(page.locator('.control-bar')).toContainText('本网页控制')
    await submit(page, 'same-tab-after-refresh')
    await expect.poll(async () => (await journal()).at(-1)?.text).toBe('same-tab-after-refresh')
    const originalOwner = controls.find(state => state.owner).owner
    assert.equal(controls.at(-1)?.owner, originalOwner)
    assert.equal(registrations, 1)

    const other = await context.newPage()
    const clonedSession = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)))
    await other.addInitScript(values => Object.entries(values).forEach(([key, value]) => sessionStorage.setItem(key, value)), clonedSession)
    await other.goto(url)
    await waitHistory(other)
    await expect(other.locator('.control-bar')).toContainText(/其他.*网页控制/)
    const previousWrites = (await journal()).length
    await submit(other, 'other-tab-blocked')
    await expect(other.locator('.thread-composer-submit')).toBeDisabled()
    assert.equal((await journal()).length, previousWrites)
    await other.close()
    assert.ok((await journal()).filter(item => item.method === 'turn/steer').every(item => item.turnId === active))
    console.log('Passed: same-tab reload and queue after lease expiry, copied-session tab blocked, same original turn, no auto-resend')
  } finally {
    await browser?.close()
    service.kill()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
