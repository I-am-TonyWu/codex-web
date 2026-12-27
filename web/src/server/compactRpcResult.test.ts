import { expect, it } from 'vitest'
import { compactRpcResult } from './codexAppServerBridge'

it('limits model settings to the four values the composer consumes', () => {
  expect(compactRpcResult('config/read', { config: { model: 'test', service_tier: 'priority', projects: { private: true } } }))
    .toEqual({ config: { model: 'test', service_tier: 'priority' } })
  expect(compactRpcResult('model/list', { data: [{ id: 'a', serviceTiers: [{ id: 'priority' }], supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'long' }] }], nextCursor: 'b' }))
    .toEqual({ data: [{ id: 'a', serviceTiers: [{ id: 'priority' }], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: 'b' })
})
it('keeps sidebar fields, progress and pagination but drops transcripts from older pages', () => {
  const page = { data: [{ id: 'a', projectId: null, updatedAt: 2, turns: [{ status: 'inProgress', items: ['large'] }] }, { id: 'a', updatedAt: 1 }], nextCursor: 'next' }
  expect(compactRpcResult('thread/list', page)).toEqual({ data: [{ id: 'a', projectId: null, updatedAt: 2, inProgress: true }], nextCursor: 'next' })
  expect(compactRpcResult('thread/read', page)).toBe(page)
})
