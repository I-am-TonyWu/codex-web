export type ComposerSlashSkill = {
  name: string
  displayName?: string
  description: string
  path: string
  scope?: string
  enabled?: boolean
}
export type ComposerSlashSuggestion =
  | {
      kind: 'command'
      name: string
      description: string
    }
  | {
      kind: 'skill'
      skill: ComposerSlashSkill
    }

export function buildComposerSubmitText(text: string, goalModeSelected: boolean): string {
  const normalizedText = text.trim()
  return goalModeSelected ? `/goal ${normalizedText}` : normalizedText
}

export function filterComposerSlashSuggestions(
  skills: ComposerSlashSkill[],
  query: string,
  limit = 20,
): ComposerSlashSuggestion[] {
  const normalizedQuery = query.trim().replace(/^\/+/, '').toLowerCase()
  const suggestions: ComposerSlashSuggestion[] = []
  const commands: Array<{ name: string; description: string }> = [
    { name: 'goal', description: '长时间运行任务直至达成目标' },
    { name: 'plan', description: '分步计划模式' },
    { name: 'compact', description: '压缩上下文历史释放空间' },
    { name: 'schedule', description: '定时或周期性运行自动化任务' },
    { name: 'browser', description: '自动化浏览器操作与网页交互' },
    { name: 'grill-me', description: '交互式提问排查决策与方案漏洞' },
    { name: 'teamwork', description: '多智能体自主协同团队协作' },
    { name: 'learn', description: '沉淀经验与偏好供未来任务复用' },
    { name: 'boost', description: '深度思考与多视角严谨验证' },
  ]
  const matchingCommands = commands.filter((command) => !normalizedQuery || command.name.includes(normalizedQuery))

  for (const command of matchingCommands) {
    if (suggestions.length >= limit) break
    suggestions.push({ kind: 'command', ...command })
  }

  const scored: Array<{ skill: ComposerSlashSkill; score: number; label: string }> = []
  for (const skill of skills) {
    const name = skill.name.trim()
    const displayName = (skill.displayName ?? '').trim()
    const description = skill.description.trim()
    const path = skill.path.trim()
    if (!name || !path) continue

    if (!normalizedQuery) {
      scored.push({ skill, score: 0, label: (displayName || name).toLowerCase() })
      continue
    }

    const aliases = [name, displayName].filter(Boolean).map((value) => value.toLowerCase())
    let score = Number.POSITIVE_INFINITY
    for (const alias of aliases) {
      if (alias === normalizedQuery) score = Math.min(score, 0)
      else if (alias.startsWith(normalizedQuery)) score = Math.min(score, 1)
      else if (alias.includes(normalizedQuery)) score = Math.min(score, 2)
    }
    if (description.toLowerCase().includes(normalizedQuery)) score = Math.min(score, 3)
    if (path.toLowerCase().includes(normalizedQuery)) score = Math.min(score, 4)
    if (!Number.isFinite(score)) continue
    scored.push({ skill, score, label: (displayName || name).toLowerCase() })
  }

  scored
    .sort((first, second) => first.score - second.score || first.label.localeCompare(second.label))
    .slice(0, Math.max(0, limit - suggestions.length))
    .forEach(({ skill }) => suggestions.push({ kind: 'skill', skill }))

  return suggestions.slice(0, Math.max(0, limit))
}
