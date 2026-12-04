/** What an answer's text becomes: a tree of plain values, with no way for it to carry markup or an unsafe link. */
import assert from 'node:assert/strict'
import { parseInline, parseMarkdown, safeHref } from '../src/renderer/markdown.ts'

assert.equal(safeHref('https://example.com/a'), 'https://example.com/a')
assert.equal(safeHref('javascript:alert(1)'), null)
assert.equal(safeHref('file:///etc/passwd'), null)
assert.equal(safeHref('data:text/html,x'), null)
assert.equal(safeHref('not a url'), null)
assert.equal(safeHref('mailto:a@example.com'), null, 'the main process opens only the web')

// markup stays text: the tree holds the characters, and the window only ever makes text nodes of them
assert.deepEqual(parseMarkdown('<img src=x onerror=alert(1)>'), [{ t: 'p', c: [{ t: 'text', v: '<img src=x onerror=alert(1)>' }] }])
// a link that may not be opened stays as it was written
assert.deepEqual(parseInline('[x](javascript:alert(1))'), [{ t: 'text', v: '[x](javascript:alert(1))' }])
assert.deepEqual(parseInline('[x](https://example.com)'), [{ t: 'link', href: 'https://example.com/', c: [{ t: 'text', v: 'x' }] }])
assert.deepEqual(parseInline('see https://example.com/a.'), [{ t: 'text', v: 'see ' }, { t: 'link', href: 'https://example.com/a', c: [{ t: 'text', v: 'https://example.com/a' }] }, { t: 'text', v: '.' }])

assert.deepEqual(parseInline('a **b** `c*d` *e*'), [
  { t: 'text', v: 'a ' }, { t: 'strong', c: [{ t: 'text', v: 'b' }] }, { t: 'text', v: ' ' }, { t: 'code', v: 'c*d' }, { t: 'text', v: ' ' }, { t: 'em', c: [{ t: 'text', v: 'e' }] },
])
assert.deepEqual(parseInline('2 * 3 * 4'), [{ t: 'text', v: '2 * 3 * 4' }], 'a spaced star is arithmetic, not emphasis')

const blocks = parseMarkdown('# Title\n\ntext\nmore\n\n- one\n- two\n  still two\n\n1. a\n2. b\n\n> said\n\n---\n\n```ts\nconst a = `x`\n```\n\n| a | b |\n| - | - |')
assert.deepEqual(blocks.map((b) => b.t), ['h', 'p', 'list', 'list', 'quote', 'hr', 'pre', 'pre'])
assert.deepEqual(blocks[2], { t: 'list', ordered: false, items: [[{ t: 'text', v: 'one' }], [{ t: 'text', v: 'two\nstill two' }]] })
assert.equal(blocks[3].t === 'list' && blocks[3].ordered, true)
assert.deepEqual(blocks[6], { t: 'pre', lang: 'ts', v: 'const a = `x`' })

// an answer still being written: an open fence shows what there is of it as code
assert.deepEqual(parseMarkdown('```\nhalf'), [{ t: 'pre', lang: '', v: 'half' }])

// a long answer made of unclosed marks is still read in good time (each of these once took seconds)
for (const unit of ['[a](', '**a ', '`a ', '- [a](']) {
  const started = performance.now()
  parseMarkdown(unit.repeat(40_000))
  const took = performance.now() - started
  assert.ok(took < 1500, `${JSON.stringify(unit)} x 40000 took ${Math.round(took)} ms`)
}

process.stdout.write('markdown: ok\n')
