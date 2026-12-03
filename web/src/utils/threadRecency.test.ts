import { expect, it } from 'vitest'
import { compareThreadRecency } from './threadRecency'
import type { UiThread } from '../types/codex'

it('sorts recent activity before creation date, falls back for missing dates and keeps ties deterministic', () => {
  const rows = [
    { id: 'old', updatedAtIso: '2026-10-01', createdAtIso: '2026-11-23' },
    { id: 'recent', updatedAtIso: '2026-11-23', createdAtIso: '2026-01-01' },
    { id: 'fallback', updatedAtIso: 'invalid', createdAtIso: '2026-11-22' },
    { id: 'unknown-z', updatedAtIso: '', createdAtIso: '' },
    { id: 'unknown-a', updatedAtIso: '', createdAtIso: '' },
  ] as UiThread[]
  expect([...rows].sort(compareThreadRecency).map(row => row.id)).toEqual(['recent', 'fallback', 'old', 'unknown-a', 'unknown-z'])
  expect(rows[0]?.id).toBe('old')
})
