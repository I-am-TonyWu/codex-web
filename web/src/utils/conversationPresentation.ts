import type { UiMessage } from '../types/codex'

export function isProcessMessage(message: UiMessage): boolean {
  return message.messageType === 'commandExecution' || message.messageType === 'imageView'
}

// Keep narration and turn boundaries intact. A stable first-item anchor keeps
// an opened group open while new operations arrive.
export function groupProcessMessages(messages: UiMessage[]): Map<string, UiMessage[]> {
  const groups = new Map<string, UiMessage[]>()
  let block: UiMessage[] = []
  const flush = () => {
    if (block.length) groups.set(block[0].id, block)
    block = []
  }
  for (const message of messages) {
    if (!isProcessMessage(message)) { flush(); continue }
    if (block.length && block[0].turnId !== message.turnId) flush()
    block.push(message)
  }
  flush()
  return groups
}

export function formatTurnDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '<1s'
  }

  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts: string[] = []

  if (hours > 0) {
    parts.push(`${hours}h`)
  }

  if (minutes > 0 || hours > 0) {
    parts.push(`${minutes}m`)
  }

  const displaySeconds = seconds > 0 || parts.length === 0 ? seconds : 0
  parts.push(`${displaySeconds}s`)
  return parts.join(' ')
}

export type CompletedTurnActivity = { messages: UiMessage[]; durationMs?: number; keepAnchor: boolean }

export function groupCompletedTurnActivity(messages: UiMessage[]): {
  activityByAnchor: Map<string, CompletedTurnActivity>
  hiddenIds: Set<string>
} {
  const byTurn = new Map<string, UiMessage[]>()
  for (const message of messages) {
    if (!message.turnId) continue
    const turn = byTurn.get(message.turnId)
    if (turn) turn.push(message)
    else byTurn.set(message.turnId, [message])
  }

  const activityByAnchor = new Map<string, CompletedTurnActivity>()
  const hiddenIds = new Set<string>()
  for (const turn of byTurn.values()) {
    const summary = turn.find(message => message.messageType === 'worked')
    const status = turn.find(message => message !== summary && message.turnStatus)?.turnStatus ?? summary?.turnStatus
    if (status !== 'completed') continue

    const replies = turn.filter(message =>
      (message.messageType === 'agentMessage' || message.messageType === 'agentMessage.live') && message.text.trim(),
    )
    const legacyAnswer = replies.some(message => message.phase === 'final_answer')
      ? undefined : replies.reverse().find(message => !message.phase)
    const steps = turn.filter(message => message.role !== 'user'
      && message.messageType !== 'worked' && message.messageType !== 'imageGeneration'
      && message.messageType !== 'plan' && message.messageType !== 'turnError'
      && message.phase !== 'final_answer' && message !== legacyAnswer)
    const anchor = steps[0] ?? summary ?? turn.find(message => message.role !== 'user')
    const durationMs = turn.find(message => message !== summary && typeof message.turnDurationMs === 'number')?.turnDurationMs
      ?? summary?.turnDurationMs
    if (!anchor || (!steps.length && !summary && durationMs === undefined)) continue

    activityByAnchor.set(anchor.id, { messages: steps, durationMs, keepAnchor: !steps.length && anchor !== summary })
    for (const step of steps.slice(1)) hiddenIds.add(step.id)
    if (summary && summary !== anchor) hiddenIds.add(summary.id)
  }
  return { activityByAnchor, hiddenIds }
}

export function commandAction(command: string): string {
  // Only describe recognizable operations. Never expose a script or claim an
  // outcome based on arbitrary output text.
  if (/\b(?:pytest|vitest|jest|vue-tsc|tsc|eslint|ruff)\b|(?:npm|pnpm)\s+(?:run\s+)?(?:test|lint|typecheck)\b/i.test(command)) return '运行检查'
  if (/\b(?:apply_patch|Set-Content|Add-Content|Out-File|WriteAllText|writeFile|New-Item)\b/i.test(command)) return '编辑或创建文件'
  if (/\b(?:Get-Content|ReadAllText|readFile|cat|head|tail)\b/i.test(command)) return '读取文件'
  if (/\b(?:rg|grep|findstr|Get-ChildItem|ls)\b/i.test(command)) return '查找文件或内容'
  if (/\b(?:vite build|tsup|build\.ps1)\b|(?:npm|pnpm)\s+run\s+build/i.test(command)) return '构建项目'
  if (/\bgit\s+(?:status|diff|log|show|rev-parse)\b/i.test(command)) return '检查代码变更'
  return '执行工具操作'
}

export function processSummary(messages: UiMessage[]): string {
  const counts = new Map<string, number>()
  for (const message of messages) {
    if (message.messageType === 'imageView') {
      counts.set('查看图片', (counts.get('查看图片') ?? 0) + (message.images?.length ?? 0))
    } else if (message.commandExecution) {
      const label = commandAction(message.commandExecution.command)
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
  }
  return [...counts].map(([label, count]) => label === '查看图片' ? `查看 ${count} 张图片` : `${label}${count > 1 ? ` ${count} 次` : ''}`).join(' · ') || '工具操作'
}

export function processStatus(messages: UiMessage[]): { label: string; tone: string } {
  const commands = messages.flatMap(message => message.commandExecution ? [message.commandExecution] : [])
  if (commands.some(command => command.status === 'inProgress')) return { label: '进行中', tone: 'running' }
  const failures = commands.filter(command => command.status === 'failed' || (command.status === 'completed' && command.exitCode !== null && command.exitCode !== 0)).length
  if (failures) return { label: `${failures} 项工具操作未成功`, tone: 'error' }
  if (commands.some(command => command.status === 'interrupted')) return { label: '已停止', tone: 'muted' }
  if (commands.some(command => command.status === 'declined')) return { label: '已拒绝', tone: 'muted' }
  return { label: '', tone: 'muted' }
}

export type TaskPresentation = { kind: string; label: string; detail: string }
export function taskPresentation(input: {
  messages: UiMessage[]; running: boolean; sending?: boolean; loading?: boolean;
  pending: boolean; error?: string; activity?: string; transferring?: boolean;
  turnStatus?: UiMessage['turnStatus'];
  connectionUncertain?: boolean;
}): TaskPresentation {
  if (input.loading) return { kind: 'loading', label: '正在同步', detail: '读取对话与任务状态' }
  if (input.connectionUncertain) return { kind: 'unknown', label: '状态待确认', detail: '正在连接后台，暂时无法确认任务状态' }
  if (input.transferring) return { kind: 'unknown', label: '正在确认状态', detail: '会话交接中' }
  if (input.pending) return { kind: 'waiting', label: '等待你处理', detail: '请查看下方的审批或问题' }
  if (input.sending) return { kind: 'running', label: '正在提交', detail: '等待后台确认任务开始' }
  if (input.running || input.activity === 'running') return { kind: 'running', label: '任务运行中', detail: '' }
  if (input.error) return { kind: 'failed', label: '任务出错', detail: '' }
  const latest = input.messages.at(-1)
  const status = input.turnStatus ?? latest?.turnStatus
  if (status === 'failed' || latest?.messageType === 'turnError') return { kind: 'failed', label: '任务出错', detail: '' }
  if (status === 'interrupted') return { kind: 'stopped', label: '任务已停止', detail: '可以继续发送消息' }
  if (status === 'completed' || latest?.messageType === 'worked') return { kind: 'completed', label: '任务已完成', detail: '' }
  if (input.activity === 'idle') return { kind: 'idle', label: '当前无运行任务', detail: '可以继续发送消息' }
  return { kind: 'unknown', label: '正在确认状态', detail: '尚未确认最新任务状态' }
}
