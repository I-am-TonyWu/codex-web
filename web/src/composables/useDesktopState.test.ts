const controlMocks = vi.hoisted(() => ({ recheckWriterControl: vi.fn(), refreshControl: vi.fn(), checkPendingSend: vi.fn(), pendingSendByThreadId: {}, conversationStates: {} }))
vi.mock('../api/conversationControl', async () => ({ ...controlMocks, conversationStates: (await import('vue')).reactive(controlMocks.conversationStates) }))
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { conversationStates } from '../api/conversationControl'
import {
  buildWorkspaceRootsProjectOrderState,
  collectWorkspaceRootPathsForProjectRemoval,
  filterGroupsByWorkspaceRoots,
  findAdjacentThreadId,
  removeThreadFromGroups,
  isThreadUnreadByLastRead,
  useDesktopState,
} from './useDesktopState'
import type { UiProjectGroup } from '../types/codex'
import type { WorkspaceRootsState } from '../api/codexGateway'

const gatewayMocks = vi.hoisted(() => ({
  archiveThread: vi.fn(),
  forkThread: vi.fn(),
  getAccountRateLimits: vi.fn(),
  getAvailableCollaborationModes: vi.fn(),
  getAvailableModelIds: vi.fn(),
  getCurrentModelConfig: vi.fn(),
  getPendingServerRequests: vi.fn(),
  getInstalledExtensions: vi.fn(),
  getThreadDetail: vi.fn(),
  getThreadGroupsPage: vi.fn(),
  getThreadQueueState: vi.fn(),
  getThreadTitleCache: vi.fn(),
  getWorkspaceRootsState: vi.fn(),
  mutateLocalProject: vi.fn(),
  generateThreadTitle: vi.fn(),
  interruptThreadTurn: vi.fn(),
  persistThreadTitle: vi.fn(),
  renameThread: vi.fn(),
  replyToServerRequest: vi.fn(),
  resumeThread: vi.fn(),
  releaseIdleThreadWriter: vi.fn(),
  revertThreadFileChanges: vi.fn(),
  rollbackThread: vi.fn(),
  setCodexSpeedMode: vi.fn(),
  setThreadQueueState: vi.fn(),
  setThreadProject: vi.fn(),
  setWorkspaceRootsState: vi.fn(),
  startThread: vi.fn(),
  startThreadTurn: vi.fn(),
  steerThreadTurn: vi.fn(),
  steerQueuedTurn: vi.fn(),
  subscribeCodexNotifications: vi.fn(),
}))

vi.mock('../api/codexGateway', () => ({
  ...gatewayMocks,
  getBackgroundThreadListLimit: vi.fn(() => 100),
  pickCodexRateLimitSnapshot: vi.fn(() => null),
}))

function thread(id: string, cwd: string, options: { hasWorktree?: boolean } = {}) {
  return {
    id,
    title: id,
    projectName: cwd ? cwd.split('/').at(-1) || cwd : 'Projectless',
    cwd,
    hasWorktree: options.hasWorktree ?? false,
    createdAtIso: '2026-04-28T00:00:00.000Z',
    updatedAtIso: '2026-04-28T00:00:00.000Z',
    preview: '',
    unread: false,
    inProgress: false,
  }
}

function installTestWindow(initialStorage: Record<string, string> = {}) {
  const store = new Map(Object.entries(initialStorage))
  vi.stubGlobal('window', {
    localStorage: {
      getItem: vi.fn((key: string) => store.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        store.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        store.delete(key)
      }),
    },
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  gatewayMocks.steerThreadTurn.mockReset().mockResolvedValue('R2')
  gatewayMocks.steerQueuedTurn.mockReset().mockResolvedValue({ turnId: 'R2' })
  controlMocks.refreshControl.mockResolvedValue({ activity: 'running', turnId: 'R2' })
  gatewayMocks.setThreadQueueState.mockResolvedValue(undefined)
  controlMocks.recheckWriterControl.mockResolvedValue({ activity: 'idle' })
  gatewayMocks.releaseIdleThreadWriter.mockResolvedValue(false)
  gatewayMocks.getThreadDetail.mockResolvedValue({ model: 'gpt-6.1-sol', modelProvider: 'openai', messages: [], inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
  gatewayMocks.getThreadQueueState.mockResolvedValue({})
  gatewayMocks.getThreadTitleCache.mockResolvedValue({ titles: {} })
  gatewayMocks.getWorkspaceRootsState.mockRejectedValue(new Error('no workspace roots state'))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('desktop writer conflict', () => {
  it.each(['queue', 'steer'] as const)('honors explicit %s mode with a pending tool question and leaves answers to the question panel', async mode => {
    installTestWindow()
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.replyToServerRequest.mockResolvedValue(undefined)
    const state = useDesktopState(); state.primeSelectedThread('question-mode'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'question-mode', turn: { id: 'R2', status: 'inProgress' } } })
    notification({ method: 'server/request', params: { id: 41, method: 'item/tool/requestUserInput', params: {
      threadId: 'question-mode', turnId: 'R2', itemId: 'q1', questions: [{ id: 'q1', header: 'Question', question: 'Choose?', options: [] }],
    } } })
    await state.sendMessageToSelectedThread('future instruction', [], [], mode)
    expect(gatewayMocks.replyToServerRequest).not.toHaveBeenCalled()
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
    if (mode === 'queue') {
      expect(state.selectedThreadQueuedMessages.value[0]?.text).toBe('future instruction')
      expect(gatewayMocks.steerThreadTurn).not.toHaveBeenCalled()
    } else expect(gatewayMocks.steerThreadTurn).toHaveBeenCalledWith('question-mode', 'R2', 'future instruction', [], [], [])
    await state.respondToPendingServerRequest({ id: 41, result: { answers: { q1: { answers: ['explicit answer'] } } } })
    expect(gatewayMocks.replyToServerRequest).toHaveBeenCalledTimes(1)
    state.stopPolling()
  })
  it('keeps queued content when the row supplement is rejected and uses the dedicated queue operation', async () => {
    installTestWindow()
    const rows = ['A', 'B'].map(id => ({ id, text: id, imageUrls: [], skills: [], fileAttachments: [], collaborationMode: 'default' }))
    gatewayMocks.getThreadQueueState.mockResolvedValue({ 'row-test': rows })
    gatewayMocks.steerQueuedTurn.mockRejectedValue(new Error('round changed'))
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState(); state.primeSelectedThread('row-test'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'row-test', turn: { id: 'R2', status: 'inProgress' } } })
    await vi.waitFor(() => expect(state.selectedThreadQueuedMessages.value).toHaveLength(2))
    await state.steerQueuedMessage('A')
    expect(gatewayMocks.steerQueuedTurn).toHaveBeenCalledWith('row-test', 'A', 'R2')
    expect(gatewayMocks.steerThreadTurn).not.toHaveBeenCalled()
    expect(gatewayMocks.setThreadQueueState).not.toHaveBeenCalled()
    expect(state.selectedThreadQueuedMessages.value).toEqual(rows)
    expect(state.isSendingMessage.value).toBe(false)
    state.stopPolling()
  })
  it('ignores an older queue refresh after a local enqueue', async () => {
    installTestWindow()
    let release!: (state: unknown) => void, notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.getThreadQueueState.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState(); state.primeSelectedThread('queue-read-race'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'queue-read-race', turn: { id: 'R2', status: 'inProgress' } } })
    await vi.waitFor(() => expect(release).toBeDefined())
    await state.sendMessageToSelectedThread('keep new queue item', [], [], 'queue')
    release({}); await Promise.resolve(); await Promise.resolve()
    expect(state.selectedThreadQueuedMessages.value[0]?.text).toBe('keep new queue item')
    state.stopPolling()
  })
  it('waits for the pending queue save before promoting a newly queued row', async () => {
    installTestWindow()
    let notification!: (value: { method: string; params: unknown }) => void, saved!: () => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState(); state.primeSelectedThread('save-before-steer'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'save-before-steer', turn: { id: 'R2', status: 'inProgress' } } })
    await vi.waitFor(() => expect(gatewayMocks.getThreadQueueState).toHaveBeenCalled())
    gatewayMocks.setThreadQueueState.mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve }))
    await state.sendMessageToSelectedThread('new row', [], [], 'queue')
    await vi.waitFor(() => expect(saved).toBeDefined())
    const id = state.selectedThreadQueuedMessages.value[0]!.id, sending = state.steerQueuedMessage(id)
    await Promise.resolve(); expect(gatewayMocks.steerQueuedTurn).not.toHaveBeenCalled()
    saved(); await sending
    expect(gatewayMocks.steerQueuedTurn).toHaveBeenCalledWith('save-before-steer', id, 'R2')
    state.stopPolling()
  })
  it('supplements the captured active round once and keeps explicit queueing for the next round', async () => {
    installTestWindow()
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState()
    state.primeSelectedThread('steer-test'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'steer-test', turn: { id: 'R2', status: 'inProgress' } } })
    await state.sendMessageToSelectedThread('same round', [], [], 'steer')
    expect(gatewayMocks.steerThreadTurn).toHaveBeenCalledWith('steer-test', 'R2', 'same round', [], [], [])
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
    expect(gatewayMocks.resumeThread).not.toHaveBeenCalled()
    await state.sendMessageToSelectedThread('next round', [], [], 'queue')
    expect(gatewayMocks.steerThreadTurn).toHaveBeenCalledTimes(1)
    expect(state.selectedThreadQueuedMessages.value[0]?.text).toBe('next round')
    state.stopPolling()
  })
  it.each(['轮次已改变', '发送结果待核对'])('rejects a failed supplement without a new turn or clearing the active task: %s', async message => {
    installTestWindow()
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    gatewayMocks.steerThreadTurn.mockRejectedValue(new Error(message))
    const state = useDesktopState()
    state.primeSelectedThread('steer-test'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'steer-test', turn: { id: 'R2', status: 'inProgress' } } })
    await expect(state.sendMessageToSelectedThread('retain draft', [], [], 'steer')).rejects.toThrow(message)
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
    expect(state.selectedThreadTaskStatus.value).toBe('inProgress')
    expect(state.isSendingMessage.value).toBe(false)
    state.stopPolling()
  })
  it('rejects another click while the original supplement is still being submitted', async () => {
    installTestWindow()
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    let finish!: () => void
    gatewayMocks.steerThreadTurn.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
    const state = useDesktopState(); state.primeSelectedThread('double-click'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'double-click', turn: { id: 'R2', status: 'inProgress' } } })
    const first = state.sendMessageToSelectedThread('once', [], [], 'steer')
    await vi.waitFor(() => expect(gatewayMocks.steerThreadTurn).toHaveBeenCalledTimes(1))
    await expect(state.sendMessageToSelectedThread('twice', [], [], 'steer')).rejects.toThrow('正在发送')
    expect(gatewayMocks.steerThreadTurn).toHaveBeenCalledTimes(1)
    finish(); await first; state.stopPolling()
  })
  it('sorts project chats by recent activity even when the desktop stores a different order', () => {
    const recent = { ...thread('recent', '/project'), createdAtIso: '2026-01-01', updatedAtIso: '2026-11-23' }
    const old = { ...thread('old', '/project'), createdAtIso: '2026-11-22', updatedAtIso: '2026-11-22' }
    const roots: WorkspaceRootsState = { order: [], labels: {}, active: [], projectOrder: ['p'], localProjects: [{ id: 'p', name: 'Project', rootPaths: ['/project'] }], projectThreadOrders: { p: ['old', 'recent'] } }
    const source = [{ projectName: 'project', threads: [old, recent] }]
    expect(filterGroupsByWorkspaceRoots(source, roots)[0]?.threads.map(row => row.id)).toEqual(['recent', 'old'])
    expect(roots.projectThreadOrders?.p).toEqual(['old', 'recent'])
    expect(source[0]?.threads[0]?.id).toBe('old')
  })
  it('updates project recency from a new turn event, without treating history reads as activity', async () => {
    installTestWindow()
    const roots: WorkspaceRootsState = { order: [], active: [], labels: {}, projectOrder: ['p'], localProjects: [{ id: 'p', name: 'Project', rootPaths: ['/project'] }] }
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue(roots)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [{ projectName: 'project', threads: [
      { ...thread('old', '/project'), updatedAtIso: '2026-11-01T00:00:00Z' },
      { ...thread('recent', '/project'), updatedAtIso: '2026-11-22T00:00:00Z' },
    ] }], nextCursor: null })
    let notification!: (value: { method: string; params: unknown; atIso: string }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState(); await state.refreshAll({ includeSelectedThreadMessages: false })
    expect(state.projectGroups.value[0]?.threads.map(row => row.id)).toEqual(['recent', 'old'])
    state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'old', turn: { id: 'R2', status: 'inProgress' } }, atIso: '2026-11-23T00:00:00Z' })
    expect(state.projectGroups.value[0]?.threads.map(row => row.id)).toEqual(['old', 'recent'])
    state.stopPolling()
  })
  it('keeps the frontend running while stop confirmation is pending and ignores an old completion', async () => {
    installTestWindow()
    gatewayMocks.setThreadQueueState.mockResolvedValue(undefined)
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    let finish!: () => void
    gatewayMocks.interruptThreadTurn.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
    const state = useDesktopState()
    state.primeSelectedThread('stop-test'); state.startPolling()
    notification({ method: 'turn/started', params: { threadId: 'stop-test', turn: { id: 'R2', status: 'inProgress' } } })
    const stopping = state.interruptSelectedThreadTurn()
    expect(state.isInterruptingTurn.value).toBe(true)
    expect(state.selectedThreadTaskStatus.value).toBe('inProgress')
    notification({ method: 'turn/completed', params: { threadId: 'stop-test', turn: { id: 'R1', status: 'completed' } } })
    expect(state.selectedThreadTaskStatus.value).toBe('inProgress')
    expect(state.isInterruptingTurn.value).toBe(true)
    notification({ method: 'turn/completed', params: { threadId: 'stop-test', turn: { id: 'R2', status: 'completed' } } })
    notification({ method: 'turn/started', params: { threadId: 'stop-test', turn: { id: 'R3', status: 'inProgress' } } })
    finish(); await stopping
    expect(state.selectedThreadTaskStatus.value).toBe('inProgress')
    expect(state.isInterruptingTurn.value).toBe(false)
    expect(gatewayMocks.interruptThreadTurn).toHaveBeenCalledWith('stop-test', 'R2')
    state.stopPolling()
    gatewayMocks.interruptThreadTurn.mockResolvedValue(undefined)
  })
  it('updates the sidebar from desktop snapshots and control polling without a web-started turn', async () => {
    installTestWindow()
    const id = 'desktop-status'
    gatewayMocks.setThreadQueueState.mockResolvedValue(undefined)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [{ projectName: 'project', threads: [thread(id, '/tmp/project')] }], nextCursor: null })
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false })
    state.primeSelectedThread(id)
    state.startPolling()
    const busy = () => state.projectGroups.value.flatMap(group => group.threads).find(thread => thread.id === id)?.inProgress
    notification({ method: 'web/thread/desktopUpdated', params: { threadId: id, status: { type: 'active' } } })
    expect(busy()).toBe(true)
    notification({ method: 'web/thread/desktopUpdated', params: { threadId: id, status: { type: 'idle' } } })
    expect(busy()).toBe(false)
    conversationStates[id] = { threadId: id, epoch: 'test', version: 1, owner: null, proof: null, activity: 'running', turnId: 'turn', transferring: false, desktopReleaseAvailable: false, executionSource: 'desktop' }
    await nextTick()
    expect(busy()).toBe(true)
    conversationStates[id] = { ...conversationStates[id]!, activity: 'idle' }
    await nextTick()
    expect(busy()).toBe(false)
    state.stopPolling(); delete conversationStates[id]
    expect(gatewayMocks.resumeThread).not.toHaveBeenCalled()
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
  })
  it('refreshes control immediately for web turns while skipping control refresh for desktopSyncOnly rollout updates', async () => {
    installTestWindow()
    const id = 'control-sync-test'
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [{ projectName: 'project', threads: [thread(id, '/tmp/project')] }], nextCursor: null })
    let notification!: (value: { method: string; params: unknown }) => void
    gatewayMocks.subscribeCodexNotifications.mockImplementation(handler => { notification = handler; return vi.fn() })
    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false })
    state.primeSelectedThread(id)
    state.startPolling()
    controlMocks.refreshControl.mockClear()

    notification({ method: 'turn/started', params: { threadId: id, turn: { id: 'desk-1', status: 'inProgress' }, executionSource: 'desktop', desktopSyncOnly: true } })
    expect(state.selectedThreadTaskStatus.value).toBe('inProgress')
    expect(controlMocks.refreshControl).not.toHaveBeenCalled()

    notification({ method: 'turn/completed', params: { threadId: id, turn: { id: 'desk-1', status: 'completed' }, executionSource: 'desktop', desktopSyncOnly: true } })
    expect(state.selectedThreadTaskStatus.value).toBe('completed')
    expect(controlMocks.refreshControl).not.toHaveBeenCalled()

    notification({ method: 'turn/started', params: { threadId: id, turn: { id: 'web-1', status: 'inProgress' } } })
    expect(controlMocks.refreshControl).toHaveBeenCalledTimes(1)
    expect(controlMocks.refreshControl).toHaveBeenCalledWith(id)

    notification({ method: 'turn/completed', params: { threadId: id, turn: { id: 'web-1', status: 'interrupted' } } })
    expect(state.selectedThreadTaskStatus.value).toBe('interrupted')
    expect(controlMocks.refreshControl).toHaveBeenCalledTimes(2)
    state.stopPolling()
  })
  it('browses history without acquiring a writer', async () => {
    installTestWindow()
    const state = useDesktopState()
    state.primeSelectedThread('history-only')
    await state.loadMessages('history-only')
    expect(gatewayMocks.getThreadDetail).toHaveBeenCalledWith('history-only')
    expect(gatewayMocks.resumeThread).not.toHaveBeenCalled()
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
  })

  it('loads a directly opened conversation while the sidebar and queue are still loading', async () => {
    installTestWindow()
    let finishQueue!: (value: {}) => void
    gatewayMocks.getThreadQueueState.mockImplementationOnce(() => new Promise(resolve => { finishQueue = resolve }))
    gatewayMocks.getThreadGroupsPage.mockResolvedValueOnce({ groups: [], nextCursor: null })
    const state = useDesktopState()
    state.primeSelectedThread('direct-history')
    const startup = state.refreshAll({ includeSelectedThreadMessages: true })
    try {
      expect(gatewayMocks.getThreadDetail).toHaveBeenCalledWith('direct-history')
      expect(gatewayMocks.getThreadGroupsPage).toHaveBeenCalledTimes(1)
      expect(gatewayMocks.resumeThread).not.toHaveBeenCalled()
    } finally {
      await Promise.resolve()
      finishQueue({})
      await startup
    }
    expect(gatewayMocks.getThreadDetail).toHaveBeenCalledTimes(1)
  })

  it('reconnects the original after release and preserves the rejected draft without sending', async () => {
    installTestWindow()
    gatewayMocks.resumeThread.mockResolvedValueOnce({ readOnly: true, model: 'gpt-6.1-sol', modelProvider: 'openai', messages: [], inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
      .mockResolvedValue({ readOnly: false, model: 'gpt-6.1-sol', modelProvider: 'openai', messages: [], inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
    const state = useDesktopState()
    state.primeSelectedThread('original-recovery')
    await expect(state.sendMessageToSelectedThread('keep my draft')).rejects.toMatchObject({ code: 'thread_writer_conflict' })
    await expect(state.retryThreadWriter('original-recovery')).resolves.toBe(true)
    expect(state.selectedThreadId.value).toBe('original-recovery')
    expect(state.getPendingThreadDraft('original-recovery')?.text).toBe('keep my draft')
    expect(state.error.value).toBe('')
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
    expect(gatewayMocks.forkThread).not.toHaveBeenCalled()
    gatewayMocks.releaseIdleThreadWriter.mockResolvedValue(true)
    state.primeSelectedThread('other-history')
    await Promise.resolve()
    expect(gatewayMocks.releaseIdleThreadWriter).not.toHaveBeenCalled()
    expect(controlMocks.recheckWriterControl).toHaveBeenCalledWith('original-recovery')
  })

  it('keeps history readable without attempting a turn or a model fallback, preserving the rejected draft', async () => {
    installTestWindow()
    gatewayMocks.resumeThread.mockResolvedValue({ readOnly: true, model: 'gpt-6.1-sol', modelProvider: 'openai',
      messages: [], inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
    const state = useDesktopState()
    state.primeSelectedThread('desktop-owned')
    await state.loadMessages('desktop-owned')
    const files = [{ label: 'report.txt', path: '/upload/report.txt', fsPath: 'C:/upload/report.txt' }]
    await expect(state.sendMessageToSelectedThread('continue this work', [], [], 'steer', files))
      .rejects.toMatchObject({ code: 'thread_writer_conflict' })
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
    expect(gatewayMocks.resumeThread).toHaveBeenCalledTimes(1)
    expect(state.error.value).toContain('此条消息未发送')
    expect(state.getPendingThreadDraft('desktop-owned')).toMatchObject({ text: 'continue this work', fileAttachments: files })
  })

  it('forks only on request, keeps the project and directory, and names the continuation distinctly', async () => {
    installTestWindow()
    const original = thread('desktop-original', 'C:/Projects/shared')
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue({ order: ['C:/Projects/shared'], active: [], labels: {}, projectOrder: ['alpha'],
      localProjects: [{ id: 'alpha', name: 'Project', rootPaths: ['C:/Projects/shared'] }],
      threadProjectAssignments: { 'desktop-original': 'alpha' }, projectlessThreadIds: [] })
    gatewayMocks.getThreadGroupsPage.mockImplementation(async () => ({
      groups: [{ projectName: 'Project', threads: gatewayMocks.forkThread.mock.calls.length
        ? [original, thread('web-continuation', original.cwd)] : [original] }], nextCursor: null,
    }))
    gatewayMocks.getThreadTitleCache.mockResolvedValue({ titles: { 'desktop-original': 'Web修订' } })
    gatewayMocks.forkThread.mockResolvedValue({ threadId: 'web-continuation', model: 'gpt-6.1-sol' })
    gatewayMocks.getThreadDetail.mockResolvedValue({ messages: [{ id: 'history', role: 'assistant', text: 'original history' }],
      inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
    const state = useDesktopState()
    state.primeSelectedThread(original.id)
    await state.refreshAll({ includeSelectedThreadMessages: false })
    expect(gatewayMocks.forkThread).not.toHaveBeenCalled()
    const continuationId = await state.forkThreadById(original.id, { webContinuation: true })
    expect(state.error.value).toBe('')
    expect(continuationId).toBe('web-continuation')
    expect(gatewayMocks.forkThread).toHaveBeenCalledTimes(1)
    expect(gatewayMocks.forkThread.mock.calls[0].slice(0, 2)).toEqual([original.id, original.cwd])
    expect(gatewayMocks.renameThread).toHaveBeenCalledWith('web-continuation', 'Web修订 · 网页接续')
    expect(gatewayMocks.setThreadProject).toHaveBeenCalledWith('web-continuation', 'alpha')
    expect(state.selectedThreadId.value).toBe('web-continuation')
    expect(gatewayMocks.startThreadTurn).not.toHaveBeenCalled()
  })
})

describe('filterGroupsByWorkspaceRoots', () => {
  it('keeps updated project and worktree IDs even without a new activity timestamp', async () => {
    const state = useDesktopState()
    const first = thread('stable', 'C:/proj')
    const roots: WorkspaceRootsState = { order: [], labels: {}, active: [], projectOrder: ['alpha'],
      localProjects: [{ id: 'alpha', name: '项目', rootPaths: ['C:/proj'], serverProjectId: 'native-alpha' }] }
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue(roots)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [{ projectName: 'proj', threads: [first] }], nextCursor: null })
    await state.syncThreadStatus({ force: true })
    expect(state.projectGroups.value[0]?.threads[0]?.hasWorktree).toBe(false)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [{ projectName: 'proj', threads: [
      { ...first, projectId: 'native-alpha', hasWorktree: true },
    ] }], nextCursor: null })
    await state.syncThreadStatus({ force: true })
    expect(state.projectGroups.value[0]?.threads[0]).toMatchObject({ projectId: 'native-alpha', hasWorktree: true })
  })
  it('refreshes project names, ordering and removals while preserving the last sidebar on network failure', async () => {
    const state = useDesktopState()
    const roots: WorkspaceRootsState = { order: ['/tmp/alpha'], labels: {}, active: [], projectOrder: ['alpha'], localProjects: [{ id: 'alpha', name: '初始名称', rootPaths: ['/tmp/alpha'] }] }
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue(roots)
    await Promise.all([state.refreshWorkspaceProjects(), state.refreshWorkspaceProjects()])
    expect(gatewayMocks.getWorkspaceRootsState).toHaveBeenCalledTimes(1)
    expect(state.projectDisplayNameById.value.alpha).toBe('初始名称')
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue({ ...roots, localProjects: [{ ...roots.localProjects![0], name: '新名称' }, { id: 'empty', name: '空项目', rootPaths: [] }], projectOrder: ['empty', 'alpha'] })
    await state.refreshWorkspaceProjects()
    expect(state.projectGroups.value.map((group) => group.projectName)).toEqual(['empty', 'alpha'])
    expect(state.projectDisplayNameById.value.alpha).toBe('新名称')
    gatewayMocks.getWorkspaceRootsState.mockRejectedValue(new Error('offline'))
    await state.refreshWorkspaceProjects()
    expect(state.projectGroups.value.map((group) => group.projectName)).toEqual(['empty', 'alpha'])
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue({ ...roots, order: [], localProjects: [], projectOrder: [] })
    await state.refreshWorkspaceProjects()
    expect(state.projectGroups.value).toEqual([])
  })
  it('groups by desktop IDs instead of thread cwd, including empty projects and explicit projectless tasks', () => {
    const state: WorkspaceRootsState = {
      order: ['C:/New/alpha', 'C:/New/beta'], labels: {}, active: [], projectOrder: ['beta', 'alpha'],
      localProjects: [{ id: 'alpha', name: '中文名称', rootPaths: ['C:/New/alpha'] }, { id: 'beta', name: 'Beta', rootPaths: ['C:/New/beta'] }],
      threadProjectAssignments: { moved: 'alpha' }, projectlessThreadIds: ['free'], projectThreadOrders: { alpha: ['inside', 'moved'] },
    }
    const source = [{ projectName: 'old', threads: [thread('moved', 'C:/Old/folder'), thread('inside', 'c:/NEW/ALPHA/sub'), thread('free', 'C:/New/alpha')] }]
    const groups = filterGroupsByWorkspaceRoots(source, state)
    expect(groups.map((group) => [group.projectName, group.threads.map((row) => row.id)])).toEqual([
      ['beta', []], ['alpha', ['inside', 'moved']], ['Projectless', ['free']],
    ])
    expect(groups[1]?.threads[1]?.cwd).toBe('C:/Old/folder')
    expect(groups[2]?.threads[0]?.projectMembership).toBe('projectless')
    expect(source[0]?.threads[0]?.projectName).toBe('folder')
  })
  it('uses durable native membership even when desktop cache or cwd disagrees', () => {
    const state: WorkspaceRootsState = { order: [], labels: {}, active: [], projectOrder: [], localProjects: [
      { id: 'legacy', serverProjectId: 'native', name: '项目', rootPaths: ['/tmp/project'] },
    ], threadProjectAssignments: { legacyChat: 'legacy' }, projectlessThreadIds: ['moved', 'removed'] }
    const source = [{ projectName: 'old', threads: [
      { ...thread('moved', '/tmp/outside'), projectId: 'native' },
      { ...thread('removed', '/tmp/project'), projectId: null },
      { ...thread('legacyChat', '/tmp/outside'), projectId: null },
    ] }]
    expect(filterGroupsByWorkspaceRoots(source, state).map(group => [group.projectName, group.threads.map(item => item.id)])).toEqual([
      ['legacy', ['legacyChat', 'moved']], ['Projectless', ['removed']],
    ])
  })
  it('keeps same-name modern projects separate and chooses the most specific registered root', () => {
    const state: WorkspaceRootsState = {
      order: ['/tmp/api', '/tmp/api/nested'], labels: {}, active: [], projectOrder: ['parent', 'nested'],
      localProjects: [{ id: 'parent', name: 'Same', rootPaths: ['/tmp/api'] }, { id: 'nested', name: 'Same', rootPaths: ['/tmp/api/nested'] }],
    }
    const source = [{ projectName: 'api', threads: [thread('parent-thread', '/tmp/api'), thread('nested-thread', '/tmp/api/nested/src'), thread('outside', '/tmp/apix')] }]
    expect(filterGroupsByWorkspaceRoots(source, state).map((group) => [group.projectName, group.threads.map((row) => row.id)])).toEqual([
      ['parent', ['parent-thread']], ['nested', ['nested-thread']], ['Projectless', ['outside']],
    ])
  })
  it('honors explicit assignments even for projectless execution directories and deduplicates history', () => {
    const state: WorkspaceRootsState = { order: ['/tmp/api'], labels: {}, active: [], projectOrder: ['project'],
      localProjects: [{ id: 'project', name: 'API', rootPaths: ['/tmp/api'] }], threadProjectAssignments: { one: 'project' } }
    const row = thread('one', '')
    const groups = filterGroupsByWorkspaceRoots([{ projectName: 'Projectless', threads: [row, row] }], state)
    expect(groups[0]?.threads).toHaveLength(1)
    expect(groups[0]?.threads[0]?.projectMembership).toBe('project')
  })
  it('does not resurrect removed legacy workspace roots when the modern project list is empty', () => {
    const state: WorkspaceRootsState = { order: [], labels: {}, active: [], projectOrder: [], localProjects: [] }
    expect(filterGroupsByWorkspaceRoots([{ projectName: 'deleted', threads: [thread('old', '/tmp/deleted')] }], state).map((group) => group.projectName)).toEqual(['Projectless'])
  })
  it('keeps projectless chats visible when workspace roots are configured', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'Projectless',
        threads: [thread('projectless-chat', '')],
      },
      {
        projectName: 'allowed-project',
        threads: [thread('allowed-chat', '/tmp/allowed-project')],
      },
      {
        projectName: 'other-project',
        threads: [thread('other-chat', '/tmp/other-project')],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/allowed-project'],
      labels: {},
      active: ['/tmp/allowed-project'],
      projectOrder: [],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => group.projectName)).toEqual([
      'Projectless',
      'allowed-project',
    ])
  })

  it('keeps workspace roots with the same folder name as separate projects', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'api',
        threads: [
          thread('first-api-chat', '/tmp/first/api'),
          thread('second-api-chat', '/tmp/second/api'),
        ],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/first/api', '/tmp/second/api'],
      labels: {},
      active: ['/tmp/first/api', '/tmp/second/api'],
      projectOrder: [],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => group.projectName)).toEqual([
      '/tmp/first/api',
      '/tmp/second/api',
    ])
  })

  it('uses Codex project-order when workspace roots are hydrated', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'alpha',
        threads: [thread('alpha-chat', '/tmp/alpha')],
      },
      {
        projectName: 'beta',
        threads: [thread('beta-chat', '/tmp/beta')],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/alpha', '/tmp/beta'],
      labels: {},
      active: ['/tmp/alpha'],
      projectOrder: ['/tmp/beta', '/tmp/alpha'],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => group.projectName)).toEqual([
      'beta',
      'alpha',
    ])
  })

  it('keeps empty duplicate workspace roots visible in Codex project order', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'TestChat',
        threads: [thread('testchat-chat', '/Users/igor/temp/TestChat')],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/Users/igor/Documents/New project 2/TestChat', '/Users/igor/temp/TestChat'],
      labels: {},
      active: ['/Users/igor/Documents/New project 2/TestChat', '/Users/igor/temp/TestChat'],
      projectOrder: ['/Users/igor/Documents/New project 2/TestChat', '/Users/igor/temp/TestChat'],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => [group.projectName, group.threads.length])).toEqual([
      ['/Users/igor/Documents/New project 2/TestChat', 0],
      ['/Users/igor/temp/TestChat', 1],
    ])
  })

  it('keeps remote projects from Codex project order visible as empty project rows', () => {
    const groups: UiProjectGroup[] = []
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/local-project'],
      labels: {},
      active: ['/tmp/local-project'],
      projectOrder: ['remote-project-id', '/tmp/local-project'],
      remoteProjects: [{
        id: 'remote-project-id',
        hostId: 'remote-ssh-discovered:a1',
        remotePath: '/home/ubuntu',
        label: 'ubuntu',
      }],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => [group.projectName, group.threads.length])).toEqual([
      ['remote-project-id', 0],
      ['local-project', 0],
    ])
  })

  it('keeps managed worktree threads under the matching workspace root project', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'codex-web-local',
        threads: [
          thread('main-chat', '/Users/igor/Git-projects/codex-web-local'),
          thread('worktree-chat', '/Users/igor/.codex/worktrees/53e7/codex-web-local', { hasWorktree: true }),
        ],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/Users/igor/Git-projects/codex-web-local'],
      labels: {},
      active: ['/Users/igor/Git-projects/codex-web-local'],
      projectOrder: ['/Users/igor/Git-projects/codex-web-local'],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => [group.projectName, group.threads.map((row) => row.id)])).toEqual([
      ['codex-web-local', ['main-chat', 'worktree-chat']],
    ])
  })

  it('keeps unregistered managed worktrees under the main root when another managed worktree root is registered', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'codex-web-local',
        threads: [
          thread('main-chat', '/Users/igor/Git-projects/codex-web-local'),
          thread('registered-worktree-chat', '/Users/igor/.codex/worktrees/a77f/codex-web-local', { hasWorktree: true }),
          thread('unregistered-worktree-chat', '/Users/igor/.codex/worktrees/53e7/codex-web-local', { hasWorktree: true }),
        ],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: [
        '/Users/igor/Git-projects/codex-web-local',
        '/Users/igor/.codex/worktrees/a77f/codex-web-local',
      ],
      labels: {
        '/Users/igor/.codex/worktrees/a77f/codex-web-local': 'codex-web-local2',
      },
      active: ['/Users/igor/Git-projects/codex-web-local'],
      projectOrder: ['/Users/igor/Git-projects/codex-web-local'],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => [group.projectName, group.threads.map((row) => row.id)])).toEqual([
      ['/Users/igor/Git-projects/codex-web-local', ['main-chat', 'unregistered-worktree-chat']],
      ['/Users/igor/.codex/worktrees/a77f/codex-web-local', ['registered-worktree-chat']],
    ])
  })

  it('does not group unrelated git worktrees under a same-leaf workspace root project', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'codex-web-local',
        threads: [
          thread('main-chat', '/Users/igor/Git-projects/codex-web-local'),
          thread('other-git-worktree-chat', '/tmp/other/.git/worktrees/codex-web-local', { hasWorktree: true }),
        ],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/Users/igor/Git-projects/codex-web-local'],
      labels: {},
      active: ['/Users/igor/Git-projects/codex-web-local'],
      projectOrder: ['/Users/igor/Git-projects/codex-web-local'],
    }

    expect(filterGroupsByWorkspaceRoots(groups, rootsState).map((group) => [group.projectName, group.threads.map((row) => row.id)])).toEqual([
      ['/Users/igor/Git-projects/codex-web-local', ['main-chat']],
    ])
  })
})

describe('removeThreadFromGroups', () => {
  it('removes an archived thread and drops the now-empty project group', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'alpha',
        threads: [thread('keep-alpha', '/tmp/alpha')],
      },
      {
        projectName: 'archived-project',
        threads: [thread('archive-me', '/tmp/archived-project')],
      },
      {
        projectName: 'beta',
        threads: [thread('keep-beta', '/tmp/beta')],
      },
      {
        projectName: 'empty-workspace-root',
        threads: [],
      },
    ]

    expect(removeThreadFromGroups(groups, 'archive-me').map((group) => [
      group.projectName,
      group.threads.map((row) => row.id),
    ])).toEqual([
      ['alpha', ['keep-alpha']],
      ['beta', ['keep-beta']],
      ['empty-workspace-root', []],
    ])
  })

  it('preserves referential identity when the thread is absent', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'alpha',
        threads: [thread('keep-alpha', '/tmp/alpha')],
      },
    ]

    expect(removeThreadFromGroups(groups, 'missing-thread')).toBe(groups)
  })
})

describe('workspace roots project persistence helpers', () => {
  it('collects duplicate-path project roots by full path when removing a project', () => {
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/first/api', '/tmp/second/api'],
      labels: {
        '/tmp/first/api': 'First API',
        '/tmp/second/api': 'Second API',
      },
      active: ['/tmp/first/api'],
      projectOrder: ['/tmp/first/api', '/tmp/second/api'],
    }

    expect([...collectWorkspaceRootPathsForProjectRemoval(rootsState, '/tmp/first/api')]).toEqual([
      '/tmp/first/api',
    ])
  })

  it('preserves remote project ids in explicit project order when persisting workspace roots', () => {
    const groups: UiProjectGroup[] = [
      {
        projectName: 'local-project',
        threads: [thread('local-chat', '/tmp/local-project')],
      },
    ]
    const rootsState: WorkspaceRootsState = {
      order: ['/tmp/local-project'],
      labels: {},
      active: ['/tmp/local-project'],
      projectOrder: ['remote-project-id', '/tmp/local-project'],
      remoteProjects: [{
        id: 'remote-project-id',
        hostId: 'remote-ssh-discovered:a1',
        remotePath: '/home/ubuntu',
        label: 'ubuntu',
      }],
    }

    expect(buildWorkspaceRootsProjectOrderState(rootsState, ['remote-project-id', 'local-project'], groups)).toEqual({
      order: ['/tmp/local-project'],
      active: ['/tmp/local-project'],
      projectOrder: ['remote-project-id', '/tmp/local-project'],
    })
  })
})

describe('thread unread state helpers', () => {
  const cutoffIso = '2026-05-01T12:00:00.000Z'

  it('uses the initialization cutoff when a thread has no read state', () => {
    expect(isThreadUnreadByLastRead('2026-05-01T11:59:59.000Z', undefined, cutoffIso)).toBe(false)
    expect(isThreadUnreadByLastRead('2026-05-01T12:00:01.000Z', undefined, cutoffIso)).toBe(true)
  })

  it('uses per-thread read state instead of the global cutoff after a thread is read', () => {
    expect(isThreadUnreadByLastRead(
      '2026-05-01T12:30:00.000Z',
      '2026-05-01T12:45:00.000Z',
      cutoffIso,
    )).toBe(false)
    expect(isThreadUnreadByLastRead(
      '2026-05-01T12:50:00.000Z',
      '2026-05-01T12:45:00.000Z',
      cutoffIso,
    )).toBe(true)
  })
})

describe('collaboration mode selection', () => {
  it('can prime an empty selected thread without clearing persisted selection', () => {
    installTestWindow({
      'codex-web-local.selected-thread-id.v1': 'thread-a',
    })

    const state = useDesktopState()

    expect(state.selectedThreadId.value).toBe('thread-a')

    state.primeSelectedThread('', { persist: false })

    expect(state.selectedThreadId.value).toBe('')
    expect(window.localStorage.getItem('codex-web-local.selected-thread-id.v1')).toBe('thread-a')
  })

  it('does not carry plan mode from new chats into existing threads', () => {
    installTestWindow({
      'codex-web-local.collaboration-mode.v1': 'plan',
    })

    const state = useDesktopState()

    expect(state.selectedCollaborationMode.value).toBe('default')

    state.setSelectedCollaborationMode('plan')

    expect(state.selectedCollaborationMode.value).toBe('plan')
    expect(window.localStorage.getItem('codex-web-local.collaboration-mode-by-context.v1')).toBe(null)

    state.primeSelectedThread('thread-a')

    expect(state.selectedCollaborationMode.value).toBe('default')

    state.setSelectedCollaborationMode('plan')
    state.primeSelectedThread('thread-b')

    expect(state.selectedCollaborationMode.value).toBe('default')

    state.primeSelectedThread('thread-a')

    expect(state.selectedCollaborationMode.value).toBe('plan')
  })
})

describe('Codex CLI availability', () => {
  it('surfaces a chat runtime error when the app-server bridge cannot find Codex CLI', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage.mockRejectedValue(new Error('Codex CLI is not available. Install @openai/codex or set CODEXUI_CODEX_COMMAND.'))

    const state = useDesktopState()

    await state.refreshAll({ awaitAncillaryRefreshes: true })

    expect(state.codexCliMissingError.value).toBe('Codex CLI not found. Install @openai/codex or set CODEXUI_CODEX_COMMAND.')
  })

  it('clears a previous Codex CLI missing banner when a later refresh fails for another reason', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage
      .mockRejectedValueOnce(new Error('Codex CLI is not available. Install @openai/codex or set CODEXUI_CODEX_COMMAND.'))
      .mockRejectedValueOnce(new Error('Connection lost'))

    const state = useDesktopState()

    await state.refreshAll({ awaitAncillaryRefreshes: true })
    expect(state.codexCliMissingError.value).toBe('Codex CLI not found. Install @openai/codex or set CODEXUI_CODEX_COMMAND.')

    await state.refreshAll({ awaitAncillaryRefreshes: true })
    expect(state.error.value).toBe('Connection lost')
    expect(state.codexCliMissingError.value).toBe('')
  })

})

describe('startup request deduplication', () => {
  it('reloads cached thread titles on forced thread refresh', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('thread-1', '/tmp/project')] }],
      nextCursor: null,
    })
    gatewayMocks.getThreadTitleCache
      .mockResolvedValueOnce({ titles: {} })
      .mockResolvedValueOnce({ titles: { 'thread-1': 'Imported title' } })

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false })
    expect(state.projectGroups.value[0]?.threads[0]?.title).toBe('thread-1')

    await state.refreshAll({ includeSelectedThreadMessages: false, forceThreadRefresh: true })

    expect(gatewayMocks.getThreadTitleCache).toHaveBeenCalledTimes(2)
    expect(state.projectGroups.value[0]?.threads[0]?.title).toBe('Imported title')
  })

  it('reuses a just-loaded thread list during startup refresh bursts', async () => {
    installTestWindow()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('thread-1', '/tmp/project')] }],
      nextCursor: null,
    })

    try {
      const state = useDesktopState()
      await state.refreshAll({ includeSelectedThreadMessages: false })
      await state.refreshAll({ includeSelectedThreadMessages: false })

      expect(gatewayMocks.getThreadGroupsPage).toHaveBeenCalledTimes(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('reuses a just-loaded skills list for the same selected cwd', async () => {
    installTestWindow()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('thread-1', '/tmp/project')] }],
      nextCursor: null,
    })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({
      skills: [{
        name: 'example',
        description: 'Example skill',
        path: '/tmp/project/.agents/skills/example/SKILL.md',
        scope: 'project',
        enabled: true,
      }],
      plugins: [],
    })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.5'])

    try {
      const state = useDesktopState()
      state.primeSelectedThread('thread-1')
      await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
      await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

      expect(gatewayMocks.getInstalledExtensions).toHaveBeenCalledTimes(1)
      expect(gatewayMocks.getInstalledExtensions).toHaveBeenCalledWith(['/tmp/project'], false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('reuses a just-loaded empty skills list for the same selected cwd', async () => {
    installTestWindow()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('thread-1', '/tmp/project')] }],
      nextCursor: null,
    })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.5'])

    try {
      const state = useDesktopState()
      state.primeSelectedThread('thread-1')
      await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
      await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

      expect(gatewayMocks.getInstalledExtensions).toHaveBeenCalledTimes(1)
      expect(state.installedSkills.value).toEqual([])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('bypasses recent thread-list reuse for event-driven thread refreshes', async () => {
    installTestWindow()
    vi.mocked(window.setTimeout).mockImplementation(((callback: TimerHandler) => {
      if (typeof callback === 'function') {
        void Promise.resolve().then(() => callback())
      }
      return 1
    }) as typeof window.setTimeout)
    let notificationHandler: ((notification: { method: string; params?: unknown }) => void) | undefined
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler as typeof notificationHandler
      return vi.fn()
    })
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('thread-1', '/tmp/project')] }],
      nextCursor: null,
    })

    try {
      const state = useDesktopState()
      await state.refreshAll({ includeSelectedThreadMessages: false })
      const callsBeforeNotification = gatewayMocks.getThreadGroupsPage.mock.calls.length
      state.startPolling()
      expect(notificationHandler).toBeDefined()
      notificationHandler!({
        method: 'thread/name/updated',
        params: {
          threadId: 'thread-1',
          threadName: 'Updated title',
        },
      })
      await Promise.resolve()
      await Promise.resolve()

      expect(gatewayMocks.getThreadGroupsPage.mock.calls.length).toBeGreaterThan(callsBeforeNotification)
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe('live error overlay', () => {
  it('shows the default thinking overlay while a selected thread is in progress without activity events', async () => {
    installTestWindow()
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.resumeThread.mockResolvedValue(null)
    gatewayMocks.getThreadDetail.mockResolvedValue({
      messages: [
        {
          id: 'user-1',
          role: 'user',
          text: 'create todo list app',
          messageType: 'userMessage',
        },
      ],
      inProgress: true,
      activeTurnId: 'turn-1',
      turnIndexByTurnId: {},
      hasMoreOlder: false,
    })

    const state = useDesktopState()
    state.primeSelectedThread('thread-thinking')
    await state.loadMessages('thread-thinking')

    expect(state.selectedLiveOverlay.value).toMatchObject({
      activityLabel: 'Thinking',
      reasoningText: '',
      errorText: '',
    })
  })

  it('keeps a new live error visible when an older persisted turn error exists', async () => {
    installTestWindow()
    let notificationHandler: (notification: { method: string; params?: unknown }) => void = () => {}
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler
      return vi.fn()
    })
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.resumeThread.mockResolvedValue(null)
    gatewayMocks.getThreadDetail.mockResolvedValue({
      messages: [
        {
          id: 'old-error',
          role: 'system',
          text: 'old persisted failure',
          messageType: 'turnError',
        },
      ],
      inProgress: false,
      activeTurnId: '',
      turnIndexByTurnId: {},
      hasMoreOlder: false,
    })

    const state = useDesktopState()
    state.primeSelectedThread('thread-with-errors')
    await state.loadMessages('thread-with-errors')
    state.startPolling()

    notificationHandler?.({
      method: 'turn/completed',
      params: {
        threadId: 'thread-with-errors',
        turnId: 'new-turn',
        turn: {
          id: 'new-turn',
          status: 'failed',
          error: { message: 'new live failure' },
        },
      },
    })

    expect(state.selectedLiveOverlay.value?.errorText).toBe('new live failure')
    expect(state.selectedThreadTaskStatus.value).toBe('failed')
  })

  it('suppresses a live error only after that same error has persisted', async () => {
    installTestWindow()
    let notificationHandler: (notification: { method: string; params?: unknown }) => void = () => {}
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler
      return vi.fn()
    })
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.resumeThread.mockResolvedValue(null)
    gatewayMocks.getThreadDetail.mockResolvedValue({
      messages: [
        {
          id: 'persisted-error',
          role: 'system',
          text: 'same failure',
          messageType: 'turnError',
        },
      ],
      inProgress: false,
      activeTurnId: '',
      turnIndexByTurnId: {},
      hasMoreOlder: false,
    })

    const state = useDesktopState()
    state.primeSelectedThread('thread-with-persisted-error')
    await state.loadMessages('thread-with-persisted-error')
    state.startPolling()

    notificationHandler?.({
      method: 'turn/completed',
      params: {
        threadId: 'thread-with-persisted-error',
        turnId: 'same-turn',
        turn: {
          id: 'same-turn',
          status: 'failed',
          error: { message: 'same failure' },
        },
      },
    })

    expect(state.selectedLiveOverlay.value).toBe(null)
  })
})

describe('provider model selection', () => {
  it('uses the new-thread selection for speed, and restores the switch if the write fails', async () => {
    installTestWindow()
    const { modelCapabilities } = await import('../api/modelCapabilities')
    modelCapabilities.latest = { efforts: ['medium'], defaultEffort: 'medium', fastTier: 'priority' }
    try {
      const state = useDesktopState()
      state.setSelectedModelIdForThread('__new-thread__', 'latest')
      gatewayMocks.setCodexSpeedMode.mockRejectedValueOnce(new Error('write failed'))
      await state.updateSelectedSpeedMode('fast')
      expect(gatewayMocks.setCodexSpeedMode).toHaveBeenCalledWith('fast', 'priority')
      expect(state.selectedSpeedMode.value).toBe('standard')
      await state.updateSelectedSpeedMode('fast')
      expect(state.selectedSpeedMode.value).toBe('fast')
    } finally { delete modelCapabilities.latest }
  })

  it('does not overwrite a model chosen while catalog refresh is pending', async () => {
    installTestWindow()
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({ model: 'muse-spark-1.3-contributor-free', providerId: 'opencode_zen', reasoningEffort: 'medium', speedMode: 'standard' })
    let release!: (models: string[]) => void
    gatewayMocks.getAvailableModelIds.mockImplementation(() => new Promise<string[]>(resolve => { release = resolve }))
    const state = useDesktopState()
    state.primeSelectedThread('zen-race')
    state.setSelectedModelId('muse-spark-1.3-contributor-free')
    const refreshing = state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    state.setSelectedModelId('mimo-v2.5-free')
    release(['muse-spark-1.3-contributor-free', 'mimo-v2.5-free'])
    await refreshing
    expect(state.selectedModelId.value).toBe('mimo-v2.5-free')
  })

  it('preserves an explicitly selected next-turn model across thread resume and reload', async () => {
    installTestWindow()
    gatewayMocks.resumeThread.mockResolvedValue({ model: 'muse-spark-1.3-contributor-free', modelProvider: 'opencode_zen', messages: [], inProgress: false, activeTurnId: '', hasMoreOlder: false, turnIndexByTurnId: {} })
    const state = useDesktopState()
    state.primeSelectedThread('zen-persist')
    state.setSelectedModelId('mimo-v2.5-free')
    await state.loadMessages('zen-persist')
    expect(state.selectedModelId.value).toBe('mimo-v2.5-free')
    const reloaded = useDesktopState()
    reloaded.primeSelectedThread('zen-persist')
    await reloaded.loadMessages('zen-persist')
    expect(reloaded.selectedModelId.value).toBe('mimo-v2.5-free')
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({ model: 'muse-spark-1.3-contributor-free', providerId: 'opencode_zen', reasoningEffort: 'medium', speedMode: 'standard' })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['muse-spark-1.3-contributor-free', 'mimo-v2.5-free'])
    await reloaded.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true, providerChanged: true })
    expect(reloaded.selectedModelId.value).toBe('mimo-v2.5-free')
  })

  it('ignores global selected-model localStorage when OpenCode Zen is the active provider', async () => {
    installTestWindow({
      'codex-web-local.selected-model-by-context.v1': JSON.stringify({
        '__new-thread__': 'gpt-5.5',
      }),
      'codex-web-local.selected-model-id.v1': 'gpt-5.5',
    })
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'big-pickle',
      providerId: 'opencode-zen',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue([
      'big-pickle',
      'deepseek-v4-flash-free',
      'ring-2.6-1t-free',
    ])

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

    expect(gatewayMocks.getAvailableModelIds).toHaveBeenCalledWith({
      includeProviderModels: true,
      requireProviderModels: true,
      onMetadata: expect.any(Function),
      providerId: 'opencode-zen',
    })
    expect(state.availableModelIds.value).toEqual([
      'big-pickle',
      'deepseek-v4-flash-free',
      'ring-2.6-1t-free',
    ])
    expect(state.selectedModelId.value).toBe('big-pickle')
    expect(state.readModelIdForThread('').trim()).toBe('big-pickle')
    expect(JSON.parse(window.localStorage.getItem('codex-web-local.selected-model-by-context.v1') ?? '{}')).toEqual({
      '__new-thread-provider__::opencode-zen': 'big-pickle',
    })
    expect(window.localStorage.getItem('codex-web-local.selected-model-id.v1')).toBe(null)
  })

  it('restores a valid provider-scoped OpenCode Zen selected model from localStorage', async () => {
    installTestWindow({
      'codex-web-local.selected-model-by-context.v1': JSON.stringify({
        '__new-thread-provider__::opencode-zen': 'ring-2.6-1t-free',
      }),
    })
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'big-pickle',
      providerId: 'opencode-zen',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue([
      'big-pickle',
      'deepseek-v4-flash-free',
      'ring-2.6-1t-free',
    ])

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

    expect(state.availableModelIds.value).toEqual([
      'big-pickle',
      'deepseek-v4-flash-free',
      'ring-2.6-1t-free',
    ])
    expect(state.selectedModelId.value).toBe('ring-2.6-1t-free')
    expect(state.readModelIdForThread('').trim()).toBe('ring-2.6-1t-free')
    expect(JSON.parse(window.localStorage.getItem('codex-web-local.selected-model-by-context.v1') ?? '{}')).toEqual({
      '__new-thread-provider__::opencode-zen': 'ring-2.6-1t-free',
    })
  })

  it('stores the new-thread Codex model in a provider-scoped slot', async () => {
    installTestWindow({
      'codex-web-local.selected-model-by-context.v1': JSON.stringify({
        '__new-thread-provider__::openrouter-free': 'openrouter/free',
      }),
    })
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue([
      'gpt-5.5',
      'gpt-5.4-mini',
    ])

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

    expect(state.selectedModelId.value).toBe('gpt-5.5')
    expect(state.readModelIdForThread('').trim()).toBe('gpt-5.5')
    expect(JSON.parse(window.localStorage.getItem('codex-web-local.selected-model-by-context.v1') ?? '{}')).toEqual({
      '__new-thread-provider__::openrouter-free': 'openrouter/free',
      '__new-thread-provider__::codex': 'gpt-5.5',
    })
  })

  it('drops stale non-Codex selected models from the Codex model list', async () => {
    installTestWindow({
      'codex-web-local.selected-model-by-context.v1': JSON.stringify({
        '__new-thread-provider__::codex': 'big-pickle',
      }),
    })
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue([
      'gpt-5.5',
      'gpt-5.4-mini',
    ])

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

    expect(state.availableModelIds.value).toEqual([
      'gpt-5.5',
      'gpt-5.4-mini',
    ])
    expect(state.availableModelIds.value).not.toContain('big-pickle')
    expect(state.selectedModelId.value).toBe('gpt-5.5')
    expect(state.readModelIdForThread('').trim()).toBe('gpt-5.5')
    expect(JSON.parse(window.localStorage.getItem('codex-web-local.selected-model-by-context.v1') ?? '{}')).toEqual({
      '__new-thread-provider__::codex': 'gpt-5.5',
    })
  })

  it('keeps an existing OpenCode Zen thread locked to Zen models after Codex auth becomes active', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('legacy-zen-thread', '/tmp/project')] }],
      nextCursor: null,
    })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.4-mini',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockImplementation(async (options?: { providerId?: string }) => {
      if (options?.providerId === 'opencode-zen') {
        return ['big-pickle', 'ring-2.6-1t-free']
      }
      return ['gpt-5.5', 'gpt-5.4-mini']
    })
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'opencode_zen',
      messages: [],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    state.primeSelectedThread('legacy-zen-thread')
    await state.loadMessages('legacy-zen-thread')
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })

    expect(gatewayMocks.getAvailableModelIds).toHaveBeenLastCalledWith({
      includeProviderModels: true,
      requireProviderModels: true,
      onMetadata: expect.any(Function),
      providerId: 'opencode-zen',
    })
    expect(state.availableModelIds.value).toEqual([
      'big-pickle',
      'ring-2.6-1t-free',
    ])
    expect(state.selectedModelId.value).toBe('big-pickle')
    expect(state.readModelIdForThread('legacy-zen-thread')).toBe('big-pickle')
    expect(state.readModelIdForThread('')).toBe('gpt-5.4-mini')
  })

  it('loads provider models for a selected provider-backed thread during scheduled refreshes', async () => {
    installTestWindow()
    vi.mocked(window.setTimeout).mockImplementation(((callback: TimerHandler) => {
      if (typeof callback === 'function') {
        void Promise.resolve().then(() => callback())
      }
      return 1
    }) as typeof window.setTimeout)
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'Project', threads: [thread('legacy-zen-thread', '/tmp/project')] }],
      nextCursor: null,
    })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.4-mini',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockImplementation(async (options?: { providerId?: string }) => {
      if (options?.providerId === 'opencode-zen') {
        return ['big-pickle', 'ring-2.6-1t-free']
      }
      return ['gpt-5.5', 'gpt-5.4-mini']
    })
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'opencode_zen',
      messages: [],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    state.primeSelectedThread('legacy-zen-thread')
    await state.loadMessages('legacy-zen-thread')
    await state.refreshAll({ includeSelectedThreadMessages: false })
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0))

    expect(gatewayMocks.getAvailableModelIds).toHaveBeenLastCalledWith({
      includeProviderModels: true,
      requireProviderModels: true,
      onMetadata: expect.any(Function),
      providerId: 'opencode-zen',
    })
    expect(state.availableModelIds.value).toEqual(['big-pickle', 'ring-2.6-1t-free'])
    expect(state.selectedModelId.value).toBe('big-pickle')
  })

  it('captures the active provider when creating a new thread', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.5', 'gpt-5.4-mini'])
    gatewayMocks.startThread.mockResolvedValue({
      threadId: 'codex-thread',
      model: 'gpt-5.5',
      modelProvider: 'openai',
    })
    gatewayMocks.startThreadTurn.mockResolvedValue('turn-1')
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.5',
      modelProvider: 'openai',
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Hi.',
          messageType: 'agentMessage',
        },
      ],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
    await state.sendMessageToNewThread('hi', '/tmp/project')

    expect(gatewayMocks.startThread).toHaveBeenCalledWith('/tmp/project', 'gpt-5.5', null)
    expect(gatewayMocks.startThreadTurn).toHaveBeenCalledWith(
      'codex-thread',
      'hi',
      [],
      'gpt-5.5',
      'medium',
      undefined,
      [],
      'default',
      undefined,
    )
    expect(state.readModelIdForThread('codex-thread')).toBe('gpt-5.5')
    expect(state.messages.value.some((message) => (
      message.role === 'user' &&
      message.text === 'hi' &&
      message.messageType === 'userMessage.optimistic'
    ))).toBe(true)

    const modelConfigCallsBeforeLoad = gatewayMocks.getCurrentModelConfig.mock.calls.length
    const availableModelCallsBeforeLoad = gatewayMocks.getAvailableModelIds.mock.calls.length
    await state.loadMessages('codex-thread')
    expect(gatewayMocks.getCurrentModelConfig).toHaveBeenCalledTimes(modelConfigCallsBeforeLoad)
    expect(gatewayMocks.getAvailableModelIds).toHaveBeenCalledTimes(availableModelCallsBeforeLoad)
    expect(state.messages.value.map((message) => `${message.role}:${message.text}`)).toEqual([
      'user:hi',
      'assistant:Hi.',
    ])
  })

  it('refreshes a loaded optimistic thread when completion events arrive', async () => {
    installTestWindow()
    vi.mocked(window.setTimeout).mockImplementation(((callback: TimerHandler) => {
      if (typeof callback === 'function') {
        void Promise.resolve().then(() => callback())
      }
      return 1
    }) as typeof window.setTimeout)
    let notificationHandler: ((notification: { method: string; params?: unknown }) => void) | undefined
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler as typeof notificationHandler
      return vi.fn()
    })
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.4-mini',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.5', 'gpt-5.4-mini'])
    gatewayMocks.startThread.mockResolvedValue({
      threadId: 'mini-thread',
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
    })
    gatewayMocks.startThreadTurn.mockResolvedValue('turn-1')
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          text: 'hi',
          messageType: 'userMessage',
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Hi.',
          messageType: 'agentMessage',
        },
      ],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
    await state.sendMessageToNewThread('hi', '/tmp/project')
    state.startPolling()
    expect(notificationHandler).toBeDefined()
    notificationHandler!({
      method: 'turn/completed',
      params: {
        threadId: 'mini-thread',
        turn: { id: 'turn-1', status: 'completed' },
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(gatewayMocks.getThreadDetail).toHaveBeenCalledWith('mini-thread')
    expect(state.selectedThreadTaskStatus.value).toBe('completed')
    expect(state.messages.value.map((message) => `${message.role}:${message.text}`)).toEqual([
      'user:hi',
      'system:Worked for <1s',
      'assistant:Hi.',
    ])
  })

  it('surfaces selected thread load failures and still refreshes models', async () => {
    installTestWindow()
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.5',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.5', 'gpt-5.4-mini'])
    gatewayMocks.getThreadDetail.mockRejectedValue(new Error('thread not found'))

    const state = useDesktopState()
    state.primeSelectedThread('missing-thread')
    await state.refreshAll({
      includeSelectedThreadMessages: true,
      awaitAncillaryRefreshes: true,
    })

    expect(state.selectedLiveOverlay.value?.errorText).toContain('thread not found')
    expect(state.availableModelIds.value).toEqual(['gpt-5.5', 'gpt-5.4-mini'])
    expect(state.selectedModelId.value).toBe('gpt-5.5')

    await state.ensureThreadMessagesLoaded('missing-thread', { silent: true })
    await state.loadMessages('missing-thread')
    expect(gatewayMocks.getThreadDetail).toHaveBeenCalledTimes(1)
    expect(gatewayMocks.resumeThread).not.toHaveBeenCalled()
  })

  it('streams live AI deltas immediately, preserves spaces in reasoning, and protects live output across transient mid-turn reads', async () => {
    installTestWindow()
    const scheduledTimeouts: Array<{ ms: number; cb: () => void }> = []
    vi.mocked(window.setTimeout).mockImplementation(((callback: TimerHandler, ms?: number) => {
      if (typeof callback === 'function') {
        if ((ms ?? 0) <= 500) {
          void Promise.resolve().then(() => callback())
        } else {
          scheduledTimeouts.push({ ms: ms ?? 0, cb: () => callback() })
        }
      }
      return scheduledTimeouts.length + 1
    }) as typeof window.setTimeout)

    let notificationHandler: ((notification: { method: string; params?: unknown }) => void) | undefined
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler as typeof notificationHandler
      return vi.fn()
    })

    const group = {
      projectName: 'proj',
      threads: [thread('t-stream', '/tmp/proj'), thread('t-bg', '/tmp/proj')],
    }
    gatewayMocks.getThreadGroupsPage.mockResolvedValue({ groups: [group], nextCursor: null })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue({ order: ['/tmp/proj'], labels: {}, active: ['/tmp/proj'], projectOrder: [] })
    gatewayMocks.getThreadTitleCache.mockResolvedValue({ titles: {} })
    gatewayMocks.getThreadQueueState.mockResolvedValue({})
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.4-mini',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.4-mini'])
    gatewayMocks.resumeThread.mockResolvedValue({
      threadId: 't-stream',
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      readOnly: false,
    })

    let resolveTurnStart!: (turnId: string) => void
    gatewayMocks.startThreadTurn.mockImplementation(() => new Promise<string>((resolve) => {
      resolveTurnStart = resolve
    }))

    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    state.startPolling()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
    await state.selectThread('t-stream')

    // Send on selected thread shows optimistic user message immediately before RPC finishes
    const sendPromise = state.sendMessageToSelectedThread('stream test')
    await nextTick()
    expect(state.messages.value.map((m) => `${m.role}:${m.text}`)).toEqual(['user:stream test'])

    resolveTurnStart('turn-live-1')
    await sendPromise

    // Simulate turn/started + reasoning deltas (with trailing whitespace) + agent deltas
    notificationHandler!({
      method: 'turn/started',
      params: { threadId: 't-stream', turn: { id: 'turn-live-1', status: 'inProgress' } },
    })
    notificationHandler!({
      method: 'item/reasoning/textDelta',
      params: { threadId: 't-stream', itemId: 'r-1', delta: 'step 1 ' },
    })
    notificationHandler!({
      method: 'item/reasoning/textDelta',
      params: { threadId: 't-stream', itemId: 'r-1', delta: 'next' },
    })
    expect(state.selectedLiveOverlay.value?.reasoningText).toBe('step 1 next')

    // Background thread receives deltas before selection (must not be dropped)
    notificationHandler!({
      method: 'item/started',
      params: { threadId: 't-bg', item: { type: 'agentMessage', id: 'bg-a-1', text: 'BG ' } },
    })
    notificationHandler!({
      method: 'item/agentMessage/delta',
      params: { threadId: 't-bg', itemId: 'bg-a-1', delta: 'live' },
    })

    notificationHandler!({
      method: 'item/started',
      params: { threadId: 't-stream', item: { type: 'agentMessage', id: 'a-live-1', text: 'Hello ' } },
    })
    notificationHandler!({
      method: 'item/agentMessage/delta',
      params: { threadId: 't-stream', itemId: 'a-live-1', delta: 'world' },
    })
    expect(state.messages.value.some((m) => m.id === 'a-live-1' && m.text === 'Hello world')).toBe(true)

    // Healthy streaming does not need a second transcript download on every status check.
    await new Promise(resolve => setTimeout(resolve, 0))
    const beforePoll = gatewayMocks.getThreadDetail.mock.calls.length
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      await state.syncThreadStatus()
      expect(gatewayMocks.getThreadDetail).toHaveBeenCalledTimes(beforePoll)
    } finally { now.mockRestore() }

    // Mid-turn transient read returning inProgress: false must NOT wipe live AI output
    gatewayMocks.getThreadDetail.mockResolvedValueOnce({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [{ id: 'u-1', role: 'user', text: 'stream test', messageType: 'userMessage' }],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })
    await state.loadMessages('t-stream', { silent: true, force: true })
    expect(state.messages.value.some((m) => m.id === 'a-live-1' && m.text === 'Hello world')).toBe(true)
    expect(state.selectedThread.value?.inProgress).toBe(true)

    // Turn completion triggers forced reload even within 2s reuse window
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [
        { id: 'u-1', role: 'user', text: 'stream test', messageType: 'userMessage' },
        { id: 'a-final-1', role: 'assistant', text: 'Hello world', messageType: 'agentMessage' },
      ],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })
    notificationHandler!({
      method: 'turn/completed',
      params: { threadId: 't-stream', turn: { id: 'turn-live-1', status: 'completed' } },
    })
    await vi.waitFor(() => {
      expect(state.selectedThread.value?.inProgress).toBe(false)
      expect(state.messages.value.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual(['Hello world'])
    })

    // Background thread kept its live message until selected
    await state.selectThread('t-bg')
    expect(state.messages.value.some((m) => m.id === 'bg-a-1' && m.text === 'BG live')).toBe(true)
    state.stopPolling()
  })

  it('syncs desktop messages via item/completed, desktopUpdated notifications, and syncThreadStatus', async () => {
    installTestWindow()
    vi.mocked(window.setTimeout).mockImplementation(((callback: TimerHandler, ms?: number) => {
      if (typeof callback === 'function' && (ms ?? 0) <= 500) {
        void Promise.resolve().then(() => callback())
      }
      return 1
    }) as typeof window.setTimeout)

    let notificationHandler: ((notification: { method: string; params?: unknown }) => void) | undefined
    gatewayMocks.subscribeCodexNotifications.mockImplementation((handler) => {
      notificationHandler = handler as typeof notificationHandler
      return vi.fn()
    })

    gatewayMocks.getThreadGroupsPage.mockResolvedValue({
      groups: [{ projectName: 'proj', threads: [thread('t-sync', '/tmp/proj')] }],
      nextCursor: null,
    })
    gatewayMocks.getAvailableCollaborationModes.mockResolvedValue([{ value: 'default', label: 'Default' }])
    gatewayMocks.getInstalledExtensions.mockResolvedValue({ skills: [], plugins: [] })
    gatewayMocks.getAccountRateLimits.mockResolvedValue(null)
    gatewayMocks.getWorkspaceRootsState.mockResolvedValue({ order: ['/tmp/proj'], labels: {}, active: ['/tmp/proj'], projectOrder: [] })
    gatewayMocks.getThreadTitleCache.mockResolvedValue({ titles: {} })
    gatewayMocks.getThreadQueueState.mockResolvedValue({})
    gatewayMocks.getPendingServerRequests.mockResolvedValue([])
    gatewayMocks.getCurrentModelConfig.mockResolvedValue({
      model: 'gpt-5.4-mini',
      providerId: '',
      reasoningEffort: 'medium',
      speedMode: 'standard',
    })
    gatewayMocks.getAvailableModelIds.mockResolvedValue(['gpt-5.4-mini'])
    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })

    const state = useDesktopState()
    state.startPolling()
    await state.refreshAll({ includeSelectedThreadMessages: false, awaitAncillaryRefreshes: true })
    await state.selectThread('t-sync')

    const callsBeforeDesktop = gatewayMocks.getThreadDetail.mock.calls.length
    notificationHandler!({
      method: 'item/completed',
      params: {
        threadId: 't-sync',
        executionSource: 'desktop',
        item: { type: 'UserMessage', id: 'desk-u-1', content: [{ type: 'text', text: 'From Desktop' }] },
      },
    })
    expect(state.messages.value.some((m) => m.id === 'desk-u-1' && m.text === 'From Desktop')).toBe(true)

    gatewayMocks.getThreadDetail.mockResolvedValue({
      model: 'gpt-5.4-mini',
      modelProvider: 'openai',
      messages: [
        { id: 'desk-u-1', role: 'user', text: 'From Desktop', messageType: 'userMessage' },
        { id: 'desk-a-1', role: 'assistant', text: 'Synced Reply', messageType: 'agentMessage' },
      ],
      inProgress: false,
      activeTurnId: '',
      hasMoreOlder: false,
      turnIndexByTurnId: {},
    })
    notificationHandler!({
      method: 'web/thread/desktopUpdated',
      params: { threadId: 't-sync', status: { type: 'idle' }, executionSource: 'desktop' },
    })
    await vi.waitFor(() => {
      expect(gatewayMocks.getThreadDetail.mock.calls.length).toBeGreaterThan(callsBeforeDesktop)
      expect(state.messages.value.map((m) => `${m.role}:${m.text}`)).toEqual([
        'user:From Desktop',
        'assistant:Synced Reply',
      ])
    })

    const callsBeforeForceSync = gatewayMocks.getThreadDetail.mock.calls.length
    await state.syncThreadStatus({ force: true })
    expect(gatewayMocks.getThreadDetail.mock.calls.length).toBeGreaterThan(callsBeforeForceSync)
    state.stopPolling()
  })
})

describe('findAdjacentThreadId', () => {
  it('selects the next thread after the archived thread', () => {
    const threads = [
      thread('first-thread', '/tmp/project'),
      thread('selected-thread', '/tmp/project'),
      thread('next-thread', '/tmp/project'),
    ]

    expect(findAdjacentThreadId(threads, 'selected-thread')).toBe('next-thread')
  })

  it('falls back to the previous thread when the last thread is archived', () => {
    const threads = [
      thread('previous-thread', '/tmp/project'),
      thread('selected-thread', '/tmp/project'),
    ]

    expect(findAdjacentThreadId(threads, 'selected-thread')).toBe('previous-thread')
  })

  it('returns no fallback when there is no adjacent thread', () => {
    expect(findAdjacentThreadId([thread('selected-thread', '/tmp/project')], 'selected-thread')).toBe('')
  })
})
