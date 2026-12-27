export type WorkspaceProject = { id: string; name: string; cwd: string; roots?: string[] }
export type WorkspaceThread = {
  id: string
  title: string
  projectId: string | null
  projectless?: true
  cwd: string
  status: string
}
export type WorkspaceMessage = { id: string; role: 'user' | 'assistant'; text: string }
export type WorkspaceTurn = { id: string; messages: WorkspaceMessage[] }
export type WorkspaceHistory = {
  thread: WorkspaceThread
  turns: WorkspaceTurn[]
  nextCursor: string | null
  cursor: string
}
export type WorkspaceBootstrap = {
  projects: WorkspaceProject[]
  threads: WorkspaceThread[]
  nextCursor: string | null
  cursor: string
  cached?: true
  recentHistory?: WorkspaceHistory
}
export type WorkspaceEvent =
  | { type: 'reset' }
  | { type: 'sidebar' }
  | { type: 'history'; threadId: string; status?: string }
  | { type: 'text'; threadId: string; turnId: string; itemId: string; delta: string }
