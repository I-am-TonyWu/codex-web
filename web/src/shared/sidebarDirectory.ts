export type SidebarEntry = { id: string } & Record<string, unknown>

export type SidebarData = {
  threads: SidebarEntry[]
  nextCursor: string | null
  roots: unknown
  titles: { titles: Record<string, string>; order: string[] }
}

export type SidebarDelta = {
  upsert: SidebarEntry[]
  remove: string[]
  order?: string[]
  nextCursor: string | null
  roots?: SidebarData['roots']
  titles?: SidebarData['titles']
}

export type SidebarReply = { revision: string; refresh: boolean } & (
  | { kind: 'full'; data: SidebarData }
  | { kind: 'unchanged' }
  | { kind: 'delta'; base: string; patch: SidebarDelta }
)

export function applySidebarReply(
  previous: { revision: string; data: SidebarData } | undefined,
  reply: SidebarReply,
): { revision: string; data: SidebarData } | undefined {
  if (reply.kind === 'full') return { revision: reply.revision, data: reply.data }
  if (reply.kind === 'unchanged') return previous?.revision === reply.revision ? previous : undefined
  if (!previous || previous.revision !== reply.base) return undefined
  const patch = reply.patch
  const entries = new Map(previous.data.threads.map(entry => [entry.id, entry]))
  for (const id of patch.remove) entries.delete(id)
  for (const entry of patch.upsert) entries.set(entry.id, entry)
  const threads = patch.order ? patch.order.flatMap(id => entries.get(id) ?? []) : [...entries.values()]
  if (threads.length !== entries.size) return undefined
  return {
    revision: reply.revision,
    data: {
      threads,
      nextCursor: patch.nextCursor,
      roots: patch.roots ?? previous.data.roots,
      titles: patch.titles ?? previous.data.titles,
    },
  }
}
