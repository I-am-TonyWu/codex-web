import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SessionSyncWatcher } from './sessionSyncWatcher'

describe('SessionSyncWatcher', () => {
  it('ignores baseline history, streams new desktop turns incrementally with partial-line safety, and detects new threads & renames', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-watcher-test-'))
    const dayDir = join(codexHome, 'sessions', '2026', '11', '28')
    await mkdir(dayDir, { recursive: true })

    const existingId = '01a22003-0000-7000-8000-000000000101'
    const existingRollout = join(dayDir, `rollout-2026-11-28T10-00-00-${existingId}.jsonl`)
    await writeFile(
      existingRollout,
      [
        JSON.stringify({
          timestamp: '2026-11-28T02:00:00.000Z',
          type: 'session_meta',
          payload: { id: existingId, cwd: 'D:/work' },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T02:00:01.000Z',
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'old-turn', last_agent_message: 'Old reply' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(codexHome, 'session_index.jsonl'),
      JSON.stringify({ id: existingId, thread_name: 'Old Title', updated_at: '2026-11-28T02:00:02Z' }) + '\n',
      'utf8',
    )

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = []
    const changedThreads: string[] = []
    const watcher = new SessionSyncWatcher({
      getCodexHomeDir: () => codexHome,
      onNotification: (n) => notifications.push(n),
      onThreadChanged: (id) => changedThreads.push(id),
    })

    try {
      // Baseline scan must not replay old turns
      await watcher.pollOnce()
      expect(notifications).toHaveLength(0)

      // Mark one web-originated turn as local -> must be skipped when flushed to disk
      watcher.markLocalEvent('turn', 'web-turn-1')
      watcher.markLocalEvent('item', 'web-user-1')
      await appendFile(
        existingRollout,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'web-turn-1' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', thread_id: existingId, turn_id: 'web-turn-1', item: { type: 'UserMessage', id: 'web-user-1', content: [{ type: 'text', text: 'From Web' }] } } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'web-turn-1', last_agent_message: 'Done' } }),
        ].join('\n') + '\n',
        'utf8',
      )
      await watcher.pollOnce()
      expect(notifications).toHaveLength(0)

      // Now simulate Desktop writing a new turn across chunked/partial writes
      const part1 = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'desk-turn-2' } }) + '\n'
      const splitLine = JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: existingId,
          turn_id: 'desk-turn-2',
          item: { type: 'UserMessage', id: 'desk-u-2', content: [{ type: 'text', text: 'From Desktop' }] },
        },
      }) + '\n'
      const half = Math.floor(splitLine.length / 2)
      await appendFile(existingRollout, part1 + splitLine.slice(0, half), 'utf8')
      await watcher.pollOnce()
      expect(notifications.map((n) => n.method)).toEqual([
        'turn/started',
        'thread/status/changed',
        'web/thread/desktopUpdated',
        'thread/updated',
      ])
      notifications.length = 0

      // Second half + streaming agent delta + final item_completed + task_complete
      await appendFile(
        existingRollout,
        splitLine.slice(half) +
          JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message_delta', turn_id: 'desk-turn-2', item_id: 'desk-a-2', delta: 'Hello ' } }) + '\n' +
          JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', thread_id: existingId, turn_id: 'desk-turn-2', item: { type: 'AgentMessage', id: 'desk-a-2', content: [{ type: 'Text', text: 'Hello world' }] } } }) + '\n' +
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'desk-turn-2', last_agent_message: 'Hello world' } }) + '\n',
        'utf8',
      )
      await watcher.pollOnce()
      expect(notifications.map((n) => n.method)).toEqual([
        'item/completed',
        'item/started',
        'item/agentMessage/delta',
        'item/agentMessage/delta',
        'item/completed',
        'turn/completed',
        'thread/status/changed',
        'web/thread/desktopUpdated',
        'thread/updated',
      ])
      expect(notifications[2]?.params.delta).toBe('Hello ')
      expect(notifications[3]?.params.delta).toBe('world')

      // Brand-new thread rollout file created on Desktop
      notifications.length = 0
      const newThreadId = '01a22003-0000-7000-8000-000000000202'
      const newRollout = join(dayDir, `rollout-2026-11-28T10-05-00-${newThreadId}.jsonl`)
      await writeFile(
        newRollout,
        [
          JSON.stringify({ timestamp: '2026-11-28T02:05:00.000Z', type: 'session_meta', payload: { id: newThreadId, cwd: 'D:/new' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'New Desktop Thread' } }),
        ].join('\n') + '\n',
        'utf8',
      )
      await appendFile(
        join(codexHome, 'session_index.jsonl'),
        JSON.stringify({ id: newThreadId, thread_name: 'Desktop Session', updated_at: '2026-11-28T02:05:01Z' }) + '\n',
        'utf8',
      )
      await watcher.pollOnce()
      expect(notifications.some((n) => n.method === 'thread/started')).toBe(true)
      expect(notifications.some((n) => n.method === 'thread/name/updated' && n.params.name === 'Desktop Session')).toBe(true)
      expect(changedThreads).toContain(existingId)
      expect(changedThreads).toContain(newThreadId)
    } finally {
      watcher.dispose()
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('starts polling only when subscribers are attached and stops on release', async () => {
    vi.useFakeTimers()
    const watcher = new SessionSyncWatcher({
      getCodexHomeDir: () => '',
      onNotification: () => {},
      pollIntervalMs: 300,
    })
    const spy = vi.spyOn(watcher, 'pollOnce')
    const rel1 = watcher.acquireSubscriber()
    const rel2 = watcher.acquireSubscriber()
    await vi.advanceTimersByTimeAsync(350)
    const callsWhileActive = spy.mock.calls.length
    expect(callsWhileActive).toBeGreaterThanOrEqual(2)
    rel1()
    await vi.advanceTimersByTimeAsync(350)
    expect(spy.mock.calls.length).toBeGreaterThan(callsWhileActive)
    rel2()
    const countAfterAllReleased = spy.mock.calls.length
    await vi.advanceTimersByTimeAsync(900)
    expect(spy.mock.calls.length).toBe(countAfterAllReleased)
    watcher.dispose()
    vi.useRealTimers()
  })

  it('decodes multi-byte UTF-8 Chinese and emoji characters cleanly across arbitrary byte boundaries and truncations', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-watcher-utf8-'))
    const dayDir = join(codexHome, 'sessions', '2026', '11', '28')
    await mkdir(dayDir, { recursive: true })
    const threadId = '11111111-2222-4333-8444-555555555555'
    const rolloutPath = join(dayDir, `rollout-${threadId}.jsonl`)
    await writeFile(
      rolloutPath,
      JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: 'C:/audit' } }) + '\n',
      'utf8',
    )

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = []
    const watcher = new SessionSyncWatcher({
      getCodexHomeDir: () => codexHome,
      onNotification: (n) => notifications.push(n),
    })

    try {
      await watcher.pollOnce()
      const expected = '中文审查🙂多字节测试'
      const rawLine = Buffer.from(
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: 'turn-utf8',
            item: { id: 'user-utf8', type: 'UserMessage', content: [{ type: 'text', text: expected }] },
          },
        }) + '\n',
        'utf8',
      )

      const zhPos = rawLine.indexOf(Buffer.from('中', 'utf8'))
      const emojiPos = rawLine.indexOf(Buffer.from('🙂', 'utf8'))
      // Split at every byte boundary inside '中' (+1, +2) and inside '🙂' (+1, +2, +3).
      const slices = [
        rawLine.subarray(0, zhPos + 1),
        rawLine.subarray(zhPos + 1, zhPos + 2),
        rawLine.subarray(zhPos + 2, emojiPos + 1),
        rawLine.subarray(emojiPos + 1, emojiPos + 3),
        rawLine.subarray(emojiPos + 3),
      ]
      for (let i = 0; i < slices.length; i++) {
        await appendFile(rolloutPath, slices[i]!)
        await watcher.pollOnce()
        if (i < slices.length - 1) {
          expect(notifications.filter((n) => n.method === 'item/completed')).toHaveLength(0)
        }
      }

      const completed = notifications.filter((n) => n.method === 'item/completed')
      expect(completed).toHaveLength(1)
      const content = (completed[0]!.params.item as { content: Array<{ text: string }> }).content
      expect(content[0]!.text).toBe(expected)

      // Test index file UTF-8 byte split + rollout truncation rebuild.
      notifications.length = 0
      const idxPath = join(codexHome, 'session_index.jsonl')
      const idxLine = Buffer.from(
        JSON.stringify({ id: threadId, thread_name: '标题🙂重命名', updated_at: '2026-11-28T03:00:00Z' }) + '\n',
        'utf8',
      )
      const idxSplit = idxLine.indexOf(Buffer.from('标', 'utf8')) + 1
      await appendFile(idxPath, idxLine.subarray(0, idxSplit))
      await watcher.pollOnce()
      await appendFile(idxPath, idxLine.subarray(idxSplit))
      await watcher.pollOnce()
      const renameEvent = notifications.find((n) => n.method === 'thread/name/updated')
      expect(renameEvent?.params.name).toBe('标题🙂重命名')

      // Truncate and rewrite shorter file -> must reset offset and emit new event cleanly.
      notifications.length = 0
      await writeFile(
        rolloutPath,
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'user_message',
            item_id: 'user-rebuilt',
            message: '重建后中文🙂',
          },
        }) + '\n',
        'utf8',
      )
      await watcher.pollOnce()
      const rebuilt = notifications.find((n) => n.method === 'item/completed')
      expect((rebuilt?.params.item as { content: Array<{ text: string }> })?.content[0]?.text).toBe('重建后中文🙂')
    } finally {
      watcher.dispose()
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})
