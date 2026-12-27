import { expect, it } from 'vitest'
import { getInlineSegments, MarkdownRenderState, renderMarkdownBlocksAsHtml } from './markdownRenderer'

const state = new MarkdownRenderState()
const render = (s: string) => renderMarkdownBlocksAsHtml(s, { cwd: 'C:/demo', highlightVersion: 0, highlighter: null, state })

it.each([
  '[报告](<C:/用户/交付/研究 (2).xlsx>)',
  ':codex-file-citation{path="C:/用户/交付/研究 (2).xlsx" artifact_kind="spreadsheet" purpose="output" sheet="Sheet1" range="A1:B4"}',
  '::codex-file-citation{path="C:/用户/交付/研究 (2).xlsx" purpose="output"}',
  '`C:\\用户\\交付\\研究 (2).xlsx`',
  'C:/用户/交付/研究 (2).xlsx。',
  'C:/用户/交付/v2.2.0/研究 (2).xlsx。',
  '[下载](/C:/用户/交付/研究%20(2).xlsx)',
  'file:///C:/用户/交付/研究%20(2).xlsx',
])('renders just a downloadable filename for %s', text => {
  const html = render(text)
  expect(html).toContain('download="研究 (2).xlsx"')
  expect(html).toContain('>研究 (2).xlsx</a>')
  expect(html).not.toContain('title="C:')
  expect(html.replace(/<[^>]+>/g, '')).not.toMatch(/用户|codex-file|purpose/)
  expect(html).toContain('/codex-local-browse/C%3A/')
})
it('keeps separate download targets for same-named files, and preserves the source line and external URL', () => {
  const html = render('- [a](C:/a/test.pdf)\n- [b](C:/b/test.pdf)\n- [link](https://example.org/a.pdf)')
  expect(html).toContain('/a/test.pdf')
  expect(html).toContain('/b/test.pdf')
  expect(html).toContain('>link</a>')
  expect(getInlineSegments('[main](src/main.ts#L8)', state)[0]).toMatchObject({displayPath:'main.ts:8'})
})
