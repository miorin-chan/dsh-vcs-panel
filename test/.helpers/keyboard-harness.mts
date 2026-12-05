import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { build } = require('esbuild')
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Convert a `data-foo-bar` attribute name to its `dataset.fooBar` key. */
function datasetKey(attr) {
  return attr.slice(5).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())
}

/** Minimal DOM element supporting focus, layout offsets, and attribute queries. */
export class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase()
    this.ownerDocument = ownerDocument
    this.props = {}
    this.dataset = {}
    this.attributes = new Map()
    this.children = []
    this.parentElement = null
    this.offsetParent = null
    this.offsetTop = 0
    this.clientWidth = 1000
    this.clientHeight = 500
    this.scrollTop = 0
    this.listeners = new Map()
    this.classList = {
      contains: token => {
        const raw = this.props.className
        return typeof raw === 'string' && raw.split(/\s+/u).includes(token)
      },
    }
  }

  applyProps(nextProps) {
    this.props = nextProps
    this.dataset = {}
    this.attributes.clear()
    for (const [key, value] of Object.entries(nextProps)) {
      if (value === undefined || value === null) continue
      if (key.startsWith('data-')) {
        this.dataset[datasetKey(key)] = String(value)
        this.attributes.set(key, String(value))
      } else if (key.startsWith('aria-') || key === 'id' || key === 'role' || key === 'title' || key === 'type') {
        this.attributes.set(key, String(value))
      }
    }
  }

  setChildren(children) {
    for (const previous of this.children) {
      if (previous instanceof FakeElement && previous.parentElement === this) {
        previous.parentElement = null
      }
    }
    this.children = children
    for (const child of children) {
      if (child instanceof FakeElement) {
        child.parentElement = this
        if (child.offsetParent === null) child.offsetParent = this
      }
    }
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body
    }
  }

  select() {}

  scrollIntoView() {}

  getAttribute(name) {
    return this.attributes.get(name) ?? null
  }

  get isConnected() {
    let cursor = this
    while (cursor.parentElement !== null && cursor.parentElement !== undefined) cursor = cursor.parentElement
    return cursor === this.ownerDocument.body || cursor === this.ownerDocument.documentElement
  }

  contains(target) {
    let cursor = target
    while (cursor !== null && cursor !== undefined) {
      if (cursor === this) return true
      cursor = cursor.parentElement
    }
    return false
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  getBoundingClientRect() {
    let top = 0
    let cursor = this
    while (cursor !== null) {
      top += cursor.offsetTop - (cursor.parentElement?.scrollTop ?? 0)
      cursor = cursor.parentElement
    }
    return { top, left: 0, width: this.clientWidth, height: 28, bottom: top + 28 }
  }

  matchesSelector(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matchesSelector(part.trim()))
    const compound = /^(\.[\w-]+)(\[.+\])$/u.exec(selector)
    if (compound !== null) return this.matchesSelector(compound[1]) && this.matchesSelector(compound[2])
    if (/^(?:\[[a-z0-9-]+(?:="[^"]*")?\]){2,}$/iu.test(selector)) {
      return [...selector.matchAll(/\[([a-z0-9-]+)(?:="([^"]*)")?\]/giu)]
        .every(([, attr, value]) => (value === undefined ? this.attributes.has(attr) : this.attributes.get(attr) === value))
    }
    const exact = /^\[([a-z0-9-]+)="([^"]*)"\]$/iu.exec(selector)
    if (exact !== null) return this.attributes.get(exact[1]) === exact[2]
    const present = /^\[([a-z0-9-]+)\]$/iu.exec(selector)
    if (present !== null) return this.attributes.has(present[1])
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1))
    return false
  }

  querySelectorAll(selector) {
    const found = []
    const visit = node => {
      for (const child of node.children) {
        if (!(child instanceof FakeElement)) continue
        if (child.matchesSelector(selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

/** Compare hook dependency arrays with React's `Object.is` semantics. */
function sameDeps(prev, next) {
  if (prev === undefined || next === undefined || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false
  }
  return true
}

/** Shallow prop equality used by `React.memo`. */
function shallowEqual(left, right) {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.is(left[key], right[key]))
}

/**
 * Create an isolated React + DOM test harness that supports stateful re-renders,
 * layout/passive effects, refs, IntersectionObserver, ResizeObserver, and rAF.
 */
export function createHarness({ width = 1000 } = {}) {
  const Fragment = Symbol('Fragment')
  const MEMO = Symbol('memo')
  const FORWARD_REF = Symbol('forwardRef')
  let activeInstance = null

  const docListeners = new Map()
  const winListeners = new Map()
  let selection = { isCollapsed: true, toString: () => '' }

  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const removeListener = (map, type, fn) => {
    map.get(type)?.delete(fn)
  }

  const document = {
    visibilityState: 'visible',
    documentElement: null,
    body: null,
    activeElement: null,
    addEventListener(type, fn) { addListener(docListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(docListeners, type, fn) },
  }
  document.documentElement = new FakeElement('html', document)
  document.body = new FakeElement('body', document)
  document.body.parentElement = document.documentElement
  document.activeElement = document.body

  const win = {
    innerWidth: width,
    innerHeight: 800,
    addEventListener(type, fn) { addListener(winListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(winListeners, type, fn) },
    getSelection() { return selection },
  }

  const frames = []
  const intersections = []
  const resizes = []

  class FakeIntersectionObserver {
    constructor(callback) {
      this.callback = callback
      this.observed = new Set()
      intersections.push(this)
    }
    observe(element) { this.observed.add(element) }
    unobserve(element) { this.observed.delete(element) }
    disconnect() { this.observed.clear() }
    trigger(predicate) {
      const entries = []
      for (const target of this.observed) {
        entries.push({ target, isIntersecting: predicate(target) })
      }
      if (entries.length > 0) this.callback(entries)
    }
  }

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
      this.observed = new Set()
      resizes.push(this)
    }
    observe(element) { this.observed.add(element) }
    unobserve(element) { this.observed.delete(element) }
    disconnect() { this.observed.clear() }
  }

  function createElement(type, rawProps, ...restChildren) {
    const source = rawProps ?? {}
    const props = { ...source }
    const key = props.key ?? null
    const ref = props.ref ?? null
    delete props.key
    delete props.ref
    if (restChildren.length === 1) props.children = restChildren[0]
    else if (restChildren.length > 1) props.children = restChildren
    return { type, key, ref, props }
  }

  const react = {
    Fragment,
    createElement,
    memo(component) {
      return { $$typeof: MEMO, type: component }
    },
    forwardRef(render) {
      return { $$typeof: FORWARD_REF, render }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
    useState(initial) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      if (idx >= inst.hooks.length) {
        inst.hooks.push({ value: typeof initial === 'function' ? initial() : initial })
      }
      const slot = inst.hooks[idx]
      const setState = action => {
        const next = typeof action === 'function' ? action(slot.value) : action
        if (!Object.is(next, slot.value)) {
          slot.value = next
          inst.dirty = true
          scheduleRender()
        }
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      if (idx >= inst.hooks.length) inst.hooks.push({ current: initial })
      return inst.hooks[idx]
    },
    useMemo(factory, deps) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev !== undefined && sameDeps(prev.deps, deps)) return prev.value
      const value = factory()
      inst.hooks[idx] = { value, deps }
      return value
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps)
    },
    useImperativeHandle(ref, create, deps) {
      react.useLayoutEffect(() => {
        assignRef(ref, create())
        return () => { assignRef(ref, null) }
      }, deps === undefined ? undefined : [...deps, ref])
    },
    useLayoutEffect(create, deps) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev === undefined || !sameDeps(prev.deps, deps)) {
        const entry = { create, deps, cleanup: prev?.cleanup }
        inst.hooks[idx] = entry
        inst.localLayout.push(entry)
      }
    },
    useEffect(create, deps) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev === undefined || !sameDeps(prev.deps, deps)) {
        const entry = { create, deps, cleanup: prev?.cleanup }
        inst.hooks[idx] = entry
        inst.localPassive.push(entry)
      }
    },
  }

  const jsxRuntime = {
    Fragment,
    jsx(type, rawProps, maybeKey) {
      const props = { ...(rawProps ?? {}) }
      if (maybeKey !== undefined) props.key = maybeKey
      return createElement(type, props)
    },
    jsxs(type, rawProps, maybeKey) {
      return jsxRuntime.jsx(type, rawProps, maybeKey)
    },
  }

  let rootElement = null
  let rootInstance = null
  let pendingLayout = []
  let pendingPassive = []
  let rendering = false
  let dirty = false

  function assignRef(ref, value) {
    if (ref === null || ref === undefined) return
    if (typeof ref === 'function') ref(value)
    else if (typeof ref === 'object') ref.current = value
  }

  function unmountNode(mounted) {
    if (mounted === null || mounted === undefined) return
    if (mounted.kind === 'component') {
      unmountNode(mounted.child)
      for (const hook of mounted.hooks) {
        if (typeof hook?.cleanup === 'function') {
          const clean = hook.cleanup
          hook.cleanup = undefined
          clean()
        }
      }
      return
    }
    if (mounted.kind === 'host') {
      for (const child of mounted.children) unmountNode(child)
      assignRef(mounted.ref, null)
      if (document.activeElement === mounted.dom) document.activeElement = document.body
      return
    }
    if (mounted.kind === 'list') {
      for (const child of mounted.items) unmountNode(child)
    }
  }

  function domNodesOf(mounted, out = []) {
    if (mounted === null || mounted === undefined) return out
    if (mounted.kind === 'text' || mounted.kind === 'host') out.push(mounted.dom)
    else if (mounted.kind === 'component') domNodesOf(mounted.child, out)
    else if (mounted.kind === 'list') {
      for (const item of mounted.items) domNodesOf(item, out)
    }
    return out
  }

  function hasDirty(mounted) {
    if (mounted === null || mounted === undefined) return false
    if (mounted.kind === 'component') return mounted.dirty === true || hasDirty(mounted.child)
    if (mounted.kind === 'host') return mounted.children.some(hasDirty)
    if (mounted.kind === 'list') return mounted.items.some(hasDirty)
    return false
  }

  function reconcile(prev, vnode) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      unmountNode(prev)
      return null
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      unmountNode(prev)
      return { kind: 'text', dom: String(vnode) }
    }
    if (Array.isArray(vnode)) {
      return reconcileList(prev?.kind === 'list' ? prev : (unmountNode(prev), null), vnode)
    }
    if (vnode.type === Fragment) {
      const items = Array.isArray(vnode.props.children)
        ? vnode.props.children
        : vnode.props.children === undefined ? [] : [vnode.props.children]
      return reconcileList(prev?.kind === 'list' ? prev : (unmountNode(prev), null), items)
    }
    const isMemo = typeof vnode.type === 'object' && vnode.type?.$$typeof === MEMO
    const inner = isMemo ? vnode.type.type : vnode.type
    const isForwardRef = typeof inner === 'object' && inner?.$$typeof === FORWARD_REF
    const fn = isForwardRef ? inner.render : inner
    if (typeof fn === 'function') {
      if (prev?.kind === 'component' && prev.fn === fn && prev.key === vnode.key) {
        if (isMemo && shallowEqual(prev.props, vnode.props) && (!isForwardRef || Object.is(prev.ref, vnode.ref)) && !hasDirty(prev)) {
          return prev
        }
        prev.dirty = false
        prev.props = vnode.props
        prev.ref = vnode.ref
        prev.hookIndex = 0
        prev.localLayout = []
        prev.localPassive = []
        const saved = activeInstance
        activeInstance = prev
        let rendered
        try {
          rendered = isForwardRef ? fn(vnode.props, vnode.ref) : fn(vnode.props)
        } finally {
          activeInstance = saved
        }
        const localLayout = prev.localLayout
        const localPassive = prev.localPassive
        prev.child = reconcile(prev.child, rendered)
        pendingLayout.push(...localLayout)
        pendingPassive.push(...localPassive)
        return prev
      }
      unmountNode(prev)
      const inst = {
        kind: 'component',
        fn,
        key: vnode.key,
        props: vnode.props,
        ref: vnode.ref,
        hooks: [],
        hookIndex: 0,
        child: null,
        localLayout: [],
        localPassive: [],
      }
      const saved = activeInstance
      activeInstance = inst
      let rendered
      try {
        rendered = isForwardRef ? fn(vnode.props, vnode.ref) : fn(vnode.props)
      } finally {
        activeInstance = saved
      }
      const localLayout = inst.localLayout
      const localPassive = inst.localPassive
      inst.child = reconcile(null, rendered)
      pendingLayout.push(...localLayout)
      pendingPassive.push(...localPassive)
      return inst
    }

    // Host element.
    const sameHost = prev?.kind === 'host' && prev.tag === vnode.type && prev.key === vnode.key
    if (!sameHost) unmountNode(prev)
    const dom = sameHost ? prev.dom : new FakeElement(vnode.type, document)
    if (!sameHost) dom.clientWidth = width
    if (sameHost && prev.ref !== vnode.ref) assignRef(prev.ref, null)
    dom.applyProps(vnode.props)
    const rawChildren = vnode.props.children
    const childList = Array.isArray(rawChildren)
      ? rawChildren
      : rawChildren === undefined ? [] : [rawChildren]
    const prevChildren = sameHost ? prev.children : []
    const nextChildren = reconcileChildren(prevChildren, childList)
    dom.setChildren(nextChildren.flatMap(child => domNodesOf(child)))
    if (!sameHost || prev.ref !== vnode.ref) assignRef(vnode.ref, dom)
    return { kind: 'host', tag: vnode.type, key: vnode.key, ref: vnode.ref, dom, children: nextChildren }
  }

  function reconcileChildren(prevList, nextVNodes) {
    const keyedPrev = new Map()
    const unkeyedPrev = []
    for (const item of prevList) {
      if (item !== null && item !== undefined && item.key !== null && item.key !== undefined) {
        keyedPrev.set(item.key, item)
      } else {
        unkeyedPrev.push(item)
      }
    }
    let unkeyedAt = 0
    const next = nextVNodes.map(vnode => {
      const key = vnode !== null && typeof vnode === 'object' && !Array.isArray(vnode) ? vnode.key : null
      if (key !== null && key !== undefined) {
        const match = keyedPrev.get(key) ?? null
        if (match !== null) keyedPrev.delete(key)
        return reconcile(match, vnode)
      }
      const candidate = unkeyedPrev[unkeyedAt++] ?? null
      return reconcile(candidate, vnode)
    })
    for (const leftover of keyedPrev.values()) unmountNode(leftover)
    for (let i = unkeyedAt; i < unkeyedPrev.length; i += 1) unmountNode(unkeyedPrev[i])
    return next
  }

  function reconcileList(prev, items) {
    const prevItems = prev?.items ?? []
    return { kind: 'list', key: null, items: reconcileChildren(prevItems, items) }
  }

  function flushEffects(list) {
    const batch = list.splice(0, list.length)
    for (const effect of batch) {
      if (typeof effect.cleanup === 'function') {
        const clean = effect.cleanup
        effect.cleanup = undefined
        clean()
      }
      const cleanup = effect.create()
      effect.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function renderNow() {
    if (rootElement === null || rendering) {
      if (rendering) dirty = true
      return
    }
    rendering = true
    try {
      do {
        dirty = false
        rootInstance = reconcile(rootInstance, rootElement)
        const nodes = domNodesOf(rootInstance)
        document.body.setChildren(nodes)
        flushEffects(pendingLayout)
        flushEffects(pendingPassive)
      } while (dirty || pendingLayout.length > 0 || pendingPassive.length > 0)
    } finally {
      rendering = false
    }
  }

  function scheduleRender() {
    if (rendering) {
      dirty = true
      return
    }
    renderNow()
  }

  let nextFrameId = 1
  const frameMap = new Map()
  const installGlobals = () => {
    const saved = {
      document: globalThis.document,
      window: globalThis.window,
      hasWindow: 'window' in globalThis,
      IntersectionObserver: globalThis.IntersectionObserver,
      ResizeObserver: globalThis.ResizeObserver,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    }
    globalThis.document = document
    globalThis.window = win
    globalThis.IntersectionObserver = FakeIntersectionObserver
    globalThis.ResizeObserver = FakeResizeObserver
    globalThis.requestAnimationFrame = callback => {
      const id = nextFrameId++
      frameMap.set(id, callback)
      frames.push(id)
      return id
    }
    globalThis.cancelAnimationFrame = id => { frameMap.delete(id) }
    return () => {
      globalThis.document = saved.document
      if (saved.hasWindow) globalThis.window = saved.window
      else delete globalThis.window
      globalThis.IntersectionObserver = saved.IntersectionObserver
      globalThis.ResizeObserver = saved.ResizeObserver
      globalThis.requestAnimationFrame = saved.requestAnimationFrame
      globalThis.cancelAnimationFrame = saved.cancelAnimationFrame
    }
  }

  return {
    react,
    jsxRuntime,
    document,
    window: win,
    intersections,
    resizes,
    installGlobals,
    setSelection(text) {
      selection = text
        ? { isCollapsed: false, toString: () => text }
        : { isCollapsed: true, toString: () => '' }
    },
    dispatchWindow(type, event = {}) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event)
      renderNow()
    },
    dispatchDocument(type, event = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
      renderNow()
    },
    mount(vnode) {
      rootElement = vnode
      renderNow()
    },
    unmount() {
      unmountNode(rootInstance)
      rootInstance = null
      rootElement = null
    },
    flushFrames() {
      while (frames.length > 0) {
        const batch = frames.splice(0, frames.length)
        for (const id of batch) {
          const callback = frameMap.get(id)
          frameMap.delete(id)
          callback?.(0)
        }
        renderNow()
      }
    },
    async settle() {
      for (let i = 0; i < 6; i += 1) {
        await new Promise(resolve => { setTimeout(resolve, 0) })
        renderNow()
        this.flushFrames()
      }
    },
    keyDown(target, key, extra = {}) {
      let prevented = false
      let stopped = false
      const event = {
        key,
        target,
        currentTarget: target,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        get defaultPrevented() { return prevented },
        preventDefault() { prevented = true },
        stopPropagation() { stopped = true },
        ...extra,
      }
      let cursor = target
      while (cursor !== null && cursor !== undefined && !stopped) {
        if (typeof cursor.props?.onKeyDown === 'function') {
          event.currentTarget = cursor
          cursor.props.onKeyDown(event)
        }
        cursor = cursor.parentElement
      }
      renderNow()
      return { prevented, stopped }
    },
    mouseClick(target, extra = {}) {
      for (const fn of [...(docListeners.get('pointerdown') ?? [])]) {
        fn({ target, button: 0, clientX: 20, clientY: 20 })
      }
      let downPrevented = false
      let downStopped = false
      const downEvent = {
        button: 0,
        target,
        currentTarget: target,
        clientX: 20,
        clientY: 20,
        get defaultPrevented() { return downPrevented },
        preventDefault() { downPrevented = true },
        stopPropagation() { downStopped = true },
      }
      let cursor = target
      while (cursor !== null && cursor !== undefined && !downStopped) {
        if (typeof cursor.props?.onMouseDown === 'function') {
          downEvent.currentTarget = cursor
          cursor.props.onMouseDown(downEvent)
        }
        cursor = cursor.parentElement
      }
      if (!downPrevented) {
        let focusable = target
        while (focusable !== null && focusable !== undefined) {
          if (focusable.tagName === 'BUTTON' || focusable.tagName === 'SELECT' || focusable.tagName === 'INPUT') {
            document.activeElement = focusable
            break
          }
          focusable = focusable.parentElement
        }
      }
      let prevented = false
      let stopped = false
      const clickEvent = {
        detail: 1,
        clientX: 20,
        clientY: 20,
        target,
        currentTarget: target,
        get defaultPrevented() { return prevented },
        preventDefault() { prevented = true },
        stopPropagation() { stopped = true },
        ...extra,
      }
      cursor = target
      while (cursor !== null && cursor !== undefined && !stopped) {
        if (typeof cursor.props?.onClick === 'function') {
          clickEvent.currentTarget = cursor
          cursor.props.onClick(clickEvent)
        }
        cursor = cursor.parentElement
      }
      renderNow()
      return { downPrevented, prevented, stopped }
    },
    keyClick(target, key = 'Enter') {
      const result = this.keyDown(target, key)
      if (!result.prevented) {
        let stopped = false
        let prevented = false
        const clickEvent = {
          detail: 0,
          target,
          currentTarget: target,
          get defaultPrevented() { return prevented },
          preventDefault() { prevented = true },
          stopPropagation() { stopped = true },
        }
        let cursor = target
        while (cursor !== null && cursor !== undefined && !stopped) {
          if (typeof cursor.props?.onClick === 'function') {
            clickEvent.currentTarget = cursor
            cursor.props.onClick(clickEvent)
          }
          cursor = cursor.parentElement
        }
        renderNow()
      }
      return result
    },
  }
}

/** Bundle a client module in memory and evaluate it against a harness's React. */
const compiledCache = new Map()
export async function loadClientModule(entryRelPath, harness) {
  let code = compiledCache.get(entryRelPath)
  if (code === undefined) {
    const built = await build({
      entryPoints: [resolve(ROOT, entryRelPath)],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime', '@deepseek-ai/*'],
      loader: { '.css': 'text' },
    })
    code = built.outputFiles[0].text
    compiledCache.set(entryRelPath, code)
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(
    specifier => {
      if (specifier === 'react') return harness.react
      if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
      throw new Error(`unexpected require(${specifier})`)
    },
    mod,
    mod.exports,
  )
  return mod.exports
}

export const t = (key, vars) => (vars === undefined ? key : `${key}:${JSON.stringify(vars)}`)

/** Extract concatenated visible text beneath one FakeElement subtree. */
export function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

/** Install a minimal fake `window` object with dispatchable resize/scroll listeners. */
export function installFakeWindow(innerWidth = 1000, innerHeight = 800) {
  const saved = globalThis.window
  const listeners = new Map()
  const fakeWindow = {
    innerWidth,
    innerHeight,
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      if (!listeners.has(key)) listeners.set(key, new Set())
      listeners.get(key).add(fn)
    },
    removeEventListener(type, fn, capture = false) {
      listeners.get(`${type}:${Boolean(capture)}`)?.delete(fn)
    },
    dispatch(type, event = {}, capture = false) {
      for (const fn of [...(listeners.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
    },
  }
  globalThis.window = fakeWindow
  return {
    window: fakeWindow,
    restore() {
      if (saved === undefined) delete globalThis.window
      else globalThis.window = saved
    },
  }
}

/** A Map-backed Storage stand-in. */
export function fakeStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
    map,
  }
}

/** Run one test body inside a harness while automatically saving and restoring globals. */
export async function withHarness(optionsOrRun, maybeRun) {
  const [options, run] = typeof optionsOrRun === 'function' ? [{}, optionsOrRun] : [optionsOrRun, maybeRun]
  const { width = 1000, fakeWindow = false } = options
  const savedFetch = globalThis.fetch
  const hasEventSource = 'EventSource' in globalThis
  const savedEventSource = globalThis.EventSource
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const harness = createHarness({ width })
  const restore = harness.installGlobals()
  const fakeWin = fakeWindow ? installFakeWindow(width) : null
  if (fakeWin !== null) harness.fakeWindow = fakeWin.window
  try {
    return await run(harness)
  } finally {
    harness.unmount()
    fakeWin?.restore()
    restore()
    globalThis.fetch = savedFetch
    if (hasEventSource) globalThis.EventSource = savedEventSource
    else delete globalThis.EventSource
    if (savedStorage === undefined) delete globalThis.sessionStorage
    else Object.defineProperty(globalThis, 'sessionStorage', savedStorage)
  }
}
