/**
 * Tests for the vendored FileDiff renderer and its defensive primitives adapter.
 *
 * `node --test` cannot parse JSX and the plugin runs tests against `lib/client/`,
 * so the test registers a tiny loader that resolves `react` to a minimal
 * element/hook stub. The component is written without JSX syntax for the same
 * reason; its element tree is inspected here without a DOM.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { register } from 'node:module'

const REACT_STUB = `
export function createElement(type, props, ...children) {
  const source = props ?? {}
  const next = { ...source }
  delete next.key
  if (children.length === 1) next.children = children[0]
  else if (children.length > 1) next.children = children
  return { type, key: source.key, props: next }
}
export const Fragment = Symbol('Fragment')
export function forwardRef(render) {
  return { $$typeof: Symbol('forwardRef'), render }
}
export function useCallback(fn) { return fn }
export function useEffect() {}
export function useLayoutEffect() {}
export function useMemo(factory) { return factory() }
export function useRef(value) { return { current: value } }
export function useState(value) { return [value, () => {}] }
export function useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() }
`

const reactUrl = 'data:text/javascript;base64,' + Buffer.from(REACT_STUB).toString('base64')
const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'react') return { url: ${JSON.stringify(reactUrl)}, shortCircuit: true }
  return nextResolve(specifier, context)
}
export async function load(url, context, nextLoad) {
  if (url.endsWith('.jsx')) return nextLoad(url, { ...context, format: 'module' })
  return nextLoad(url, context)
}
`
register('data:text/javascript,' + encodeURIComponent(loaderSource))

const diffModule = await import(new URL('../lib/client/diff/FileDiff.js', import.meta.url))

const {
  FileDiff,
  default: FileDiffDefault,
  hunkRows,
  splitRows,
  renderedHunks,
  isOneSided,
  isValidDiff,
  MAX_RENDERED_LINES,
} = diffModule

// ---------------------------------------------------------------------------
// Small element-tree helpers (no DOM).
// ---------------------------------------------------------------------------

/** Render function and forwardRef components with the stubbed hooks until only host nodes remain. */
function renderTree(node) {
  if (node === null || node === undefined) return node
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return renderTree(node.type(node.props))
  if (typeof node.type === 'object' && node.type !== null && typeof node.type.render === 'function') {
    return renderTree(node.type.render(node.props, node.props?.ref ?? null))
  }
  const children = node.props?.children
  if (children === undefined) return node
  return { ...node, props: { ...node.props, children: renderTree(children) } }
}

/** Every element in a tree, depth first. */
function elements(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  elements(node.props?.children, out)
  return out
}

/** The text content of a node, including nested token spans. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function hasClass(element, className) {
  const value = element?.props?.className
  return typeof value === 'string' && value.split(' ').includes(className)
}

function findByClass(tree, className) {
  return elements(tree).find(element => hasClass(element, className))
}

function findByAttribute(tree, attribute) {
  return elements(tree).find(element => Object.hasOwn(element.props ?? {}, attribute))
}

function renderFileDiff(props) {
  return renderTree(FileDiff(props))
}

function tFor(calls) {
  return (key, vars) => {
    calls.push({ key, vars })
    return vars === undefined ? key : `${key}:${vars.count}`
  }
}

function withTestPrimitives(primitives, run) {
  const previous = globalThis.__DSH_TEST_PRIMITIVES__
  globalThis.__DSH_TEST_PRIMITIVES__ = primitives
  try {
    return run()
  } finally {
    if (previous === undefined) delete globalThis.__DSH_TEST_PRIMITIVES__
    else globalThis.__DSH_TEST_PRIMITIVES__ = previous
  }
}

const HUNK = { oldStart: 10, oldLines: 3, newStart: 20, newLines: 3, lines: [' ctx', '-old', '+new'] }

function textDiff(overrides = {}) {
  return {
    kind: 'text',
    path: 'src/view.jsx',
    before: true,
    after: true,
    hunks: [HUNK],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Row numbering.
// ---------------------------------------------------------------------------

test('MAX_RENDERED_LINES is 5000 and the module exposes named and default FileDiff', () => {
  assert.equal(MAX_RENDERED_LINES, 5000)
  assert.equal(typeof FileDiff, 'function')
  assert.equal(FileDiffDefault, FileDiff)
})

test('hunkRows numbers context, deletion, and addition lines', () => {
  const rows = hunkRows(HUNK)
  assert.deepEqual(rows, [
    { kind: 'context', old: 10, new: 20, text: 'ctx' },
    { kind: 'del', old: 11, new: undefined, text: 'old' },
    { kind: 'add', old: undefined, new: 21, text: 'new' },
  ])
})

test('hunkRows keeps numbering independent per hunk', () => {
  const first = hunkRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' one', '-two'] })
  const second = hunkRows({ oldStart: 100, oldLines: 2, newStart: 200, newLines: 2, lines: ['+x', ' y'] })
  assert.deepEqual(first.map(row => [row.old, row.new]), [[1, 1], [2, undefined]])
  assert.deepEqual(second.map(row => [row.old, row.new]), [[undefined, 200], [100, 201]])
})

test('hunkRows treats an empty payload line as context and strips the prefix', () => {
  const rows = hunkRows({ oldStart: 5, oldLines: 2, newStart: 5, newLines: 2, lines: [' ', '-'] })
  assert.deepEqual(rows, [
    { kind: 'context', old: 5, new: 5, text: '' },
    { kind: 'del', old: 6, new: undefined, text: '' },
  ])
})

// ---------------------------------------------------------------------------
// Side-by-side pairing.
// ---------------------------------------------------------------------------

test('splitRows pairs a deletion run with the following addition run row by row', () => {
  const rows = splitRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: ['-a', '-b', '+x', '+y', '+z'] })
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], { left: { no: 1, text: 'a', kind: 'del' }, right: { no: 1, text: 'x', kind: 'add' } })
  assert.deepEqual(rows[1], { left: { no: 2, text: 'b', kind: 'del' }, right: { no: 2, text: 'y', kind: 'add' } })
  assert.deepEqual(rows[2], { right: { no: 3, text: 'z', kind: 'add' } })
  assert.equal(Object.hasOwn(rows[2], 'left'), false)
})

test('splitRows puts context on both sides and flushes runs in order', () => {
  const rows = splitRows({ oldStart: 3, oldLines: 5, newStart: 7, newLines: 5, lines: ['-a', '+b', ' c', '-d', '+e', '+f'] })
  assert.deepEqual(rows, [
    { left: { no: 3, text: 'a', kind: 'del' }, right: { no: 7, text: 'b', kind: 'add' } },
    {
      left: { no: 4, text: 'c', kind: 'context' },
      right: { no: 8, text: 'c', kind: 'context' },
    },
    { left: { no: 5, text: 'd', kind: 'del' }, right: { no: 9, text: 'e', kind: 'add' } },
    { right: { no: 10, text: 'f', kind: 'add' } },
  ])
})

test('splitRows handles addition-only and deletion-only runs', () => {
  const additions = splitRows({ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ['+a', '+b'] })
  assert.deepEqual(additions, [
    { right: { no: 1, text: 'a', kind: 'add' } },
    { right: { no: 2, text: 'b', kind: 'add' } },
  ])
  const deletions = splitRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 0, lines: ['-a', '-b'] })
  assert.deepEqual(deletions, [
    { left: { no: 1, text: 'a', kind: 'del' } },
    { left: { no: 2, text: 'b', kind: 'del' } },
  ])
})

// ---------------------------------------------------------------------------
// Truncation.
// ---------------------------------------------------------------------------

const makeHunk = count => ({ oldStart: 1, oldLines: count, newStart: 1, newLines: count, lines: Array.from({ length: count }, () => '+x') })

test('renderedHunks keeps hunks under the line budget unchanged', () => {
  const hunks = [makeHunk(3000), makeHunk(2000)]
  const result = renderedHunks(hunks)
  assert.equal(result.truncated, false)
  assert.equal(result.hunks.length, 2)
  assert.equal(result.hunks[0], hunks[0])
  assert.equal(result.hunks[1], hunks[1])
})

test('renderedHunks shortens the straddling hunk and reports truncation', () => {
  const first = makeHunk(3000)
  const second = makeHunk(3000)
  const result = renderedHunks([first, second])
  assert.equal(result.truncated, true)
  assert.equal(result.hunks.length, 2)
  assert.equal(result.hunks[0], first)
  assert.equal(result.hunks[1].lines.length, 2000)
  assert.equal(first.lines.length, 3000)
  assert.equal(second.lines.length, 3000)
})

test('renderedHunks stops after the budget and reports truncation', () => {
  const hunks = [makeHunk(5000), makeHunk(1)]
  const result = renderedHunks(hunks)
  assert.equal(result.truncated, true)
  assert.equal(result.hunks.length, 1)
  assert.equal(result.hunks[0], hunks[0])
})

test('renderedHunks accepts empty hunks and an empty list without truncation', () => {
  const emptyHunk = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 0, lines: [] }
  const result = renderedHunks([emptyHunk])
  assert.deepEqual(result, { hunks: [emptyHunk], truncated: false })
  assert.deepEqual(renderedHunks([]), { hunks: [], truncated: false })
})

// ---------------------------------------------------------------------------
// One-sided detection.
// ---------------------------------------------------------------------------

test('isOneSided is true only for addition-only or deletion-only comparisons', () => {
  assert.equal(isOneSided({ hunks: [{ lines: ['+a'] }] }), true)
  assert.equal(isOneSided({ hunks: [{ lines: ['-a'] }] }), true)
  assert.equal(isOneSided({ hunks: [{ lines: ['+a', '-b'] }] }), false)
  assert.equal(isOneSided({ hunks: [{ lines: [' ctx'] }] }), false)
  assert.equal(isOneSided({ hunks: [] }), false)
  assert.equal(isOneSided({ hunks: [{ lines: ['+a'] }, { lines: ['-b'] }] }), false)
})

// ---------------------------------------------------------------------------
// FileDiff states.
// ---------------------------------------------------------------------------

test('FileDiff renders loading and missing states through t', () => {
  const calls = []
  const loading = renderFileDiff({ state: 'loading', split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(hasClass(loading, 'vcs-diff-root'), true)
  // Loading draws the outline of a comparison; only its label reaches the text.
  const shape = findByClass(loading, 'vcs-diff-skeleton')
  assert.equal(shape.props.role, 'status')
  assert.equal(shape.props['aria-busy'], 'true')
  assert.equal(hasClass(shape, 'vcs-skeleton'), true, 'it shares the delayed fade-in')
  assert.equal(findByClass(loading, 'vcs-diff-status'), undefined, 'no status sentence is shown')
  assert.equal(textOf(loading), 'diff.loading')

  const undefinedState = renderFileDiff({ state: undefined, split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(textOf(undefinedState), 'diff.loading')

  const missing = renderFileDiff({ state: 'missing', split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(textOf(missing), 'diff.missing')
  assert.deepEqual(calls.map(call => call.key), ['diff.loading', 'diff.loading', 'diff.missing'])
})

test('FileDiff error state renders an outline retry button and calls retry', () => {
  const calls = []
  let retried = 0
  const tree = renderFileDiff({
    state: 'error',
    split: false,
    wrap: false,
    retry() { retried += 1 },
    t: tFor(calls),
  })
  const button = elements(tree).find(element => element.type === 'button')
  assert.ok(button, 'expected a retry button')
  assert.equal(button.props.type, 'button')
  assert.equal(hasClass(button, 'vcs-diff-retry'), true)
  assert.equal(button.props['data-button-variant'], 'outline')
  assert.equal(button.props['data-button-size'], 'sm')
  assert.equal(textOf(button), 'diff.retry')
  assert.equal(textOf(tree).includes('diff.error'), true)
  button.props.onClick()
  assert.equal(retried, 1)

  // Null or malformed payloads degrade to the retryable error state instead of throwing.
  assert.equal(isValidDiff(null), false)
  assert.equal(isValidDiff({ kind: 'text' }), false)
  assert.equal(isValidDiff({ kind: 'binary', path: 'a.bin' }), true)
  assert.equal(isValidDiff(textDiff()), true)
  for (const invalid of [null, 42, {}, { kind: 'text' }, { kind: 'unknown' }]) {
    const fallback = renderFileDiff({ state: invalid, split: false, wrap: false, retry() { retried += 1 }, t: tFor([]) })
    assert.equal(textOf(fallback).includes('diff.error'), true)
  }
})

test('FileDiff renders binary and oversized notices through t', () => {
  const calls = []
  const t = tFor(calls)
  assert.equal(textOf(renderFileDiff({ state: { kind: 'binary', path: 'img.png' }, split: false, wrap: false, retry() {}, t })), 'diff.binary')
  assert.equal(textOf(renderFileDiff({ state: { kind: 'oversized', path: 'big.txt' }, split: false, wrap: false, retry() {}, t })), 'diff.oversized')
  assert.deepEqual(calls.map(call => call.key), ['diff.binary', 'diff.oversized'])
})

// ---------------------------------------------------------------------------
// Text comparison rendering.
// ---------------------------------------------------------------------------

test('FileDiff unified view renders hunk header, numbers, signs, and token spans', () => {
  const tree = renderFileDiff({ state: textDiff(), split: false, wrap: false, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')
  assert.equal(body.props['data-review-view'], 'unified')
  assert.equal(body.props['data-review-wrap'], undefined)

  const header = findByAttribute(tree, 'data-diff-hunk-header')
  assert.equal(textOf(header), '@@ -10,3 +20,3 @@')
  assert.equal(header.props.tabIndex, -1, 'a hunk header is focusable as a navigation stop')

  const rows = elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-line'))
  assert.deepEqual(rows.map(row => row.props['data-diff-line']), ['context', 'del', 'add'])
  assert.equal(hasClass(rows[0], 'vcs-diff-line'), true)
  assert.equal(hasClass(rows[0], 'vcs-diff-context'), true)
  assert.equal(hasClass(rows[1], 'vcs-diff-del'), true)
  assert.equal(hasClass(rows[2], 'vcs-diff-add'), true)
  assert.deepEqual(rows.map(row => textOf(row)), ['1020 ctx', '11-old', '21+new'])
})

test('FileDiff highlights file text via DSH primitives without innerHTML and degrades cleanly without them', () => {
  const state = textDiff({ path: 'a.js', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+const answer = "yes"'] }] })

  // Without runtime primitives, FileDiff renders plain monospace text safely.
  const plainTree = renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor([]) })
  const plainText = findByClass(plainTree, 'vcs-diff-text')
  assert.equal(textOf(plainText), 'const answer = "yes"')
  assert.equal(Object.hasOwn(plainText.props ?? {}, 'data-diff-code'), false)

  // With DSH primitives seeded, FileDiff renders Shiki token style spans without innerHTML.
  const seededTree = withTestPrimitives({
    languageForPath: path => (path.endsWith('.js') ? 'typescript' : undefined),
    useCodeHighlighter: language => code => {
      if (language !== 'typescript') return undefined
      return code.split('\n').map(line => (
        line.startsWith('const')
          ? [{ text: 'const', style: { color: 'var(--shiki-token-keyword)' } }, { text: line.slice(5), style: { color: 'var(--shiki-foreground)' } }]
          : [{ text: line, style: { color: 'var(--shiki-foreground)' } }]
      ))
    },
  }, () => renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor([]) }))
  for (const element of elements(seededTree)) {
    assert.equal(Object.hasOwn(element.props ?? {}, 'dangerouslySetInnerHTML'), false)
  }
  const text = findByClass(seededTree, 'vcs-diff-text')
  assert.equal(text.props['data-diff-code'], '')
  assert.equal(textOf(text), 'const answer = "yes"')
  const highlighted = elements(text).filter(element => element.props?.style?.color === 'var(--shiki-token-keyword)')
  assert.equal(highlighted.length, 1)
  assert.equal(textOf(highlighted[0]), 'const')
})

test('FileDiff states created, deleted, and unchanged comparisons', () => {
  const cases = [
    { diff: textDiff({ before: false }), key: 'diff.created' },
    { diff: textDiff({ after: false }), key: 'diff.deleted' },
    { diff: textDiff({ hunks: [] }), key: 'diff.unchanged' },
  ]
  for (const entry of cases) {
    const calls = []
    const tree = renderFileDiff({ state: entry.diff, split: false, wrap: false, retry() {}, t: tFor(calls) })
    assert.equal(textOf(findByAttribute(tree, 'data-diff-note')), entry.key)
    assert.equal(calls.some(call => call.key === entry.key), true)
  }
})

test('FileDiff renders coarse and truncation notes with the count', () => {
  const calls = []
  const state = textDiff({
    coarse: true,
    hunks: [makeHunk(3000), makeHunk(3000)],
  })
  const tree = renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor(calls), locale: 'en-US' })
  assert.equal(textOf(findByAttribute(tree, 'data-diff-coarse')), 'diff.coarse')
  assert.equal(textOf(findByAttribute(tree, 'data-diff-truncated')), 'diff.truncated.other:5,000')
  assert.deepEqual(calls.find(call => call.key === 'diff.truncated.other').vars, { count: '5,000' })
  assert.equal(elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-line')).length, 5000)
})

test('FileDiff split view renders two synced columns', () => {
  const tree = renderFileDiff({ state: textDiff(), split: true, wrap: false, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')
  assert.equal(body.props['data-review-view'], 'split')
  const columns = elements(tree).filter(element => hasClass(element, 'vcs-diff-column'))
  assert.deepEqual(columns.map(column => column.props['data-diff-side']), ['left', 'right'])
  assert.equal(typeof columns[0].props.onScroll, 'function')
  const sideRows = elements(tree).filter(element => hasClass(element, 'vcs-diff-side-line'))
  assert.equal(sideRows.length, 4)
})

test('FileDiff split with wrap renders split rows in one column', () => {
  const tree = renderFileDiff({ state: textDiff(), split: true, wrap: true, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')
  assert.equal(body.props['data-review-view'], 'split')
  assert.equal(body.props['data-review-wrap'], true)
  assert.equal(elements(tree).some(element => hasClass(element, 'vcs-diff-column')), false)
  assert.equal(elements(tree).filter(element => hasClass(element, 'vcs-diff-split-line')).length, 2)
})

test('FileDiff falls back to one column for one-sided comparisons', () => {
  const tree = renderFileDiff({
    state: textDiff({ hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+only'] }] }),
    split: true,
    wrap: false,
    retry() {},
    t: tFor([]),
  })
  assert.equal(findByAttribute(tree, 'data-review-view').props['data-review-view'], 'unified')
  assert.equal(elements(tree).some(element => hasClass(element, 'vcs-diff-column')), false)
})
