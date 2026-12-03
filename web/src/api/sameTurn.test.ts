import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withControlRequests } from './controlTestFixture'

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('navigator', { userAgent: 'test' })
  const saved = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) })
})
afterEach(() => vi.unstubAllGlobals())
it('sends a supplement with the captured turn and full attachments, without changing model or mode', async () => {
  const fetch = vi.fn(async (_: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    expect(body.method).toBe('turn/steer')
    expect(body.requestId).toBeTruthy()
    expect(body.params).toMatchObject({ threadId: 't', expectedTurnId: 'R2', input: [
      { type: 'text', text: expect.stringContaining('extra'), text_elements: [] },
      { type: 'image', url: 'https://example.com/img.png' },
      { type: 'skill', name: 'skill', path: '/skills/example' },
    ] })
    expect(body.params.input[0].text).toContain('/tmp/input.txt')
    expect(body.params.model).toBeUndefined()
    expect(body.params.collaborationMode).toBeUndefined()
    return new Response(JSON.stringify({ result: { turnId: 'R2' } }))
  })
  vi.stubGlobal('fetch', withControlRequests(fetch))
  const { steerThreadTurn } = await import('./codexGateway')
  expect(await steerThreadTurn('t', 'R2', 'extra', ['https://example.com/img.png'], [{ name: 'skill', path: '/skills/example' }], [{ label: 'input.txt', path: '/tmp/input.txt', fsPath: '/tmp/input.txt' }])).toBe('R2')
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('preserves an uncertain supplement and blocks another submit after the response is lost', async () => {
  const fetch = vi.fn(async () => { throw Error('connection lost after submission') })
  vi.stubGlobal('fetch', withControlRequests(fetch))
  const { steerThreadTurn } = await import('./codexGateway')
  await expect(steerThreadTurn('t', 'R2', 'marker')).rejects.toThrow('connection lost')
  const { pendingSendByThreadId } = await import('./conversationControl')
  expect(pendingSendByThreadId.t?.id).toBeTruthy()
  await expect(steerThreadTurn('t', 'R2', 'marker')).rejects.toMatchObject({ code: 'delivery_uncertain' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('keeps delivery protection if a successful envelope names a different round', async () => {
  vi.stubGlobal('fetch', withControlRequests(vi.fn(async () => new Response(JSON.stringify({ result: { turnId: 'R3' } })))))
  const { steerThreadTurn } = await import('./codexGateway')
  await expect(steerThreadTurn('t', 'R2', 'marker')).rejects.toMatchObject({ code: 'delivery_uncertain' })
  const { pendingSendByThreadId } = await import('./conversationControl')
  expect(pendingSendByThreadId.t?.id).toBeTruthy()
})
