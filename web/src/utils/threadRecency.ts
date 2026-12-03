import type { UiThread } from '../types/codex'

export function compareThreadRecency(first: UiThread, second: UiThread): number {
  const timestamp = (thread: UiThread) => Date.parse(thread.updatedAtIso) || Date.parse(thread.createdAtIso) || 0
  return timestamp(second) - timestamp(first) || first.id.localeCompare(second.id)
}
