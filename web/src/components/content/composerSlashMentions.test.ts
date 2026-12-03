import { describe, expect, it } from 'vitest'
import { buildComposerSubmitText, filterComposerSlashSuggestions } from './composerSlashMentions'

const skills = [
  { name: 'browser-use', displayName: 'Browser Use', description: 'Browser automation helper', path: '/skills/browser-use/SKILL.md' },
  { name: 'openai-docs', displayName: 'OpenAI Docs', description: 'Official docs helper', path: '/skills/openai-docs/SKILL.md' },
]

describe('composerSlashMentions', () => {
  it('shows slash commands before skills for an empty slash query', () => {
    expect(filterComposerSlashSuggestions(skills, '').map((item) => item.kind === 'command' ? `/${item.name}` : `/${item.skill.name}`)).toEqual([
      '/goal',
      '/plan',
      '/compact',
      '/schedule',
      '/browser',
      '/grill-me',
      '/teamwork',
      '/learn',
      '/boost',
      '/browser-use',
      '/openai-docs',
    ])
  })

  it('filters commands and skills by the slash query', () => {
    expect(filterComposerSlashSuggestions(skills, 'go')).toEqual([
      { kind: 'command', name: 'goal', description: '长时间运行任务直至达成目标' },
    ])
    expect(filterComposerSlashSuggestions(skills, 'pl')).toEqual([
      { kind: 'command', name: 'plan', description: '分步计划模式' },
    ])
    expect(filterComposerSlashSuggestions(skills, 'browser').map((item) => item.kind === 'skill' ? item.skill.name : item.name)).toEqual(['browser', 'browser-use'])
  })

  it('matches skill descriptions and paths', () => {
    expect(filterComposerSlashSuggestions(skills, 'official').map((item) => item.kind === 'skill' ? item.skill.name : item.name)).toEqual(['openai-docs'])
    expect(filterComposerSlashSuggestions(skills, 'browser-use').map((item) => item.kind === 'skill' ? item.skill.name : item.name)).toEqual(['browser-use'])
  })

  it('routes goal mode text through the existing goal slash command', () => {
    expect(buildComposerSubmitText('Ship the composer fix', true)).toBe('/goal Ship the composer fix')
    expect(buildComposerSubmitText('Regular prompt', false)).toBe('Regular prompt')
  })
})
