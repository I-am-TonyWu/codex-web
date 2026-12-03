import { describe, expect, it } from 'vitest'
import {
  MarkdownRenderState,
  escapeHtml,
  getCachedMessageBlocks,
  getInlineSegments,
  parseMessageBlocks,
  renderListItemContentAsHtml,
  renderMarkdownBlocksAsHtml,
} from './markdownRenderer'
import { buildDiffViewerLines, fileChangeKey, inferDiffViewerLanguage } from './diffViewer'
import { groupThreadsByDesktopProjects } from '../composables/threadGrouping'

describe('frontend extracted markdown, diff viewer, and grouping utilities', () => {
  it('escapes HTML safely with fast-path on clean text', () => {
    expect(escapeHtml('plain ASCII and 中文 123')).toBe('plain ASCII and 中文 123')
    expect(escapeHtml('<script>"a" & \'b\'</script>')).toBe('&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;')
  })

  it('parses markdown blocks, inline links, files, lists, and code blocks accurately', () => {
    const state = new MarkdownRenderState()
    const blocks = parseMessageBlocks('# Title\n\nSee [app.ts](src/app.ts#L12) and `inline`.\n\n- **Bold** item\n\nNext paragraph\n\n- [x] Checked\n\n```ts\nconst x = 1\n```')
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'unorderedList', 'paragraph', 'taskList', 'codeBlock'])

    const cached = getCachedMessageBlocks('m1', 'Hello **world**', 'C:/repo', state)
    expect(cached).toHaveLength(1)
    expect(getCachedMessageBlocks('m1', 'Hello **world**', 'C:/repo', state)).toBe(cached)

    const segments = getInlineSegments('Open [doc](README.md) or https://example.com', state)
    expect(segments.some((s) => s.kind === 'file')).toBe(true)
    expect(segments.some((s) => s.kind === 'url')).toBe(true)

    const html = renderMarkdownBlocksAsHtml('Paragraph with `code` and **bold**', {
      cwd: 'C:/repo',
      highlightVersion: 0,
      highlighter: null,
      state,
    })
    expect(html).toContain('<code class="message-inline-code">code</code>')
    expect(html).toContain('<strong class="message-bold-text">bold</strong>')

    const listHtml = renderListItemContentAsHtml(
      { paragraphs: ['First line'] },
      { cwd: 'C:/repo', highlightVersion: 0, highlighter: null, state },
    )
    expect(listHtml).toContain('First line')
  })

  it('builds structured unified and synthetic diff lines and detects language', () => {
    const change = {
      path: 'src/index.ts',
      operation: 'update' as const,
      diff: '@@ -10,2 +10,2 @@\n keep\n-old\n+new\n',
      addedLineCount: 1,
      removedLineCount: 1,
    }
    expect(fileChangeKey(change)).toBe('src/index.ts\u0000')
    expect(inferDiffViewerLanguage(change)).toBe('typescript')
    expect(buildDiffViewerLines(change).map((l) => l.kind)).toEqual(['hunk', 'context', 'remove', 'add'])
  })

  it('groups threads by desktop project membership without redundant work', () => {
    const grouped = groupThreadsByDesktopProjects(
      [
        {
          projectName: 'raw',
          threads: [
            { id: 't1', title: 'One', projectName: 'raw', projectId: 'p1', cwd: 'C:/proj', hasWorktree: false, createdAtIso: '2026-11-27T00:00:00Z', updatedAtIso: '2026-11-27T01:00:00Z', preview: '', unread: false, inProgress: false },
            { id: 't2', title: 'Two', projectName: 'raw', cwd: 'C:/other', hasWorktree: false, createdAtIso: '2026-11-27T00:00:00Z', updatedAtIso: '2026-11-27T02:00:00Z', preview: '', unread: false, inProgress: false },
          ],
        },
      ],
      {
        order: ['C:/proj'],
        active: ['C:/proj'],
        labels: {},
        projectOrder: ['p1'],
        localProjects: [{ id: 'p1', name: 'Proj', rootPaths: ['C:/proj'], serverProjectId: undefined }],
        projectlessThreadIds: ['t2'],
      },
    )
    expect(grouped.map((g) => g.projectName)).toEqual(['p1', 'Projectless'])
    expect(grouped[0]!.threads.map((t) => t.id)).toEqual(['t1'])
    expect(grouped[1]!.threads.map((t) => t.id)).toEqual(['t2'])
  })
})
