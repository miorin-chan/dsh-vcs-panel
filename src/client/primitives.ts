/**
 * Defensive runtime adapter for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * DSH seeds `@deepseek-ai/dsh-client-ui-primitives` into the Web shell's
 * frozen module table (`window.__ModuleLoader__`), so external plugins share
 * its live CSS Modules, icon sprite, and lazy Shiki highlighter without
 * bundling a second copy. Every lookup is guarded behind `try/catch` with
 * token-styled fallbacks so a future DSH release or a standalone Node test
 * degrades cleanly instead of failing to load.
 *
 * Written without JSX so `scripts/build.mjs` mirrors it to
 * `lib/client/primitives.js` alongside `FileDiff.ts`.
 */

import {
  createElement as h,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
} from 'react'
import type {
  ButtonHTMLAttributes,
  ChangeEvent,
  ComponentType,
  ForwardRefExoticComponent,
  InputHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefAttributes,
} from 'react'
import type {
  ButtonVariant,
  CodeHighlighter,
  HighlightSpan,
  SegmentedControlOption,
  StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'

export type {
  ButtonVariant,
  CodeHighlighter,
  HighlightSpan,
  SegmentedControlOption,
  StateDotState,
}

declare const require: ((specifier: string) => unknown) | undefined

interface RuntimePrimitives {
  Button?: unknown
  Input?: unknown
  SegmentedControl?: unknown
  Checkbox?: unknown
  StateDot?: unknown
  IconSearchOutlineRegular?: unknown
  languageForPath?: (path: string) => string | undefined
  useCodeHighlighter?: (language: string | undefined) => CodeHighlighter
}

interface GlobalWithTestPrimitives {
  __DSH_TEST_PRIMITIVES__?: RuntimePrimitives
}

let cachedPrimitives: RuntimePrimitives | null | undefined

/** Resolve DSH's seeded UI primitives module once, or read a test override. */
function resolvePrimitives(): RuntimePrimitives | null {
  const override = (globalThis as GlobalWithTestPrimitives).__DSH_TEST_PRIMITIVES__
  if (override !== undefined) return override
  if (cachedPrimitives !== undefined) return cachedPrimitives
  if (typeof require !== 'function') {
    cachedPrimitives = null
    return null
  }
  try {
    const loaded = require('@deepseek-ai/dsh-client-ui-primitives')
    cachedPrimitives = typeof loaded === 'object' && loaded !== null ? (loaded as RuntimePrimitives) : null
  } catch {
    cachedPrimitives = null
  }
  return cachedPrimitives
}

/**
 * Whether a runtime export is a renderable React component.
 * React 18 represents `forwardRef` and `memo` wrappers as `{ $$typeof }` objects.
 */
function isComponent(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export interface PrimitiveButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, DataAttributes {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string | undefined
  children?: ReactNode
}

/** DSH `Button` with a token-styled native `<button>` fallback. */
export const Button = forwardRef<HTMLButtonElement, PrimitiveButtonProps>(function Button(
  { variant = 'ghost', size = 'md', icon, className, children, ...rest },
  ref,
) {
  const RuntimeButton = resolvePrimitives()?.Button
  if (isComponent(RuntimeButton)) {
    const Component = RuntimeButton as ForwardRefExoticComponent<PrimitiveButtonProps & RefAttributes<HTMLButtonElement>>
    return h(Component, { ref, variant, size, icon, className, ...rest }, children)
  }
  return h(
    'button',
    {
      ref,
      type: 'button',
      'data-vcs-fallback': '',
      'data-button-variant': variant,
      'data-button-size': size,
      className,
      ...rest,
    },
    icon != null ? h('span', { className: 'vcs-btn-icon' }, icon) : null,
    children,
  )
})

export interface PrimitiveInputProps extends InputHTMLAttributes<HTMLInputElement>, DataAttributes {
  icon?: ReactNode
  className?: string | undefined
}

/** DSH `Input` with a token-styled native `<input>` wrapper fallback. */
export const Input = forwardRef<HTMLInputElement, PrimitiveInputProps>(function Input(
  { icon, className, ...rest },
  ref,
) {
  const RuntimeInput = resolvePrimitives()?.Input
  if (isComponent(RuntimeInput)) {
    const Component = RuntimeInput as ForwardRefExoticComponent<PrimitiveInputProps & RefAttributes<HTMLInputElement>>
    return h(Component, { ref, icon, className, ...rest })
  }
  return h(
    'span',
    {
      'data-vcs-fallback': '',
      className: className ? `vcs-input-fallback ${className}` : 'vcs-input-fallback',
    },
    icon != null ? h('span', { className: 'vcs-input-icon' }, icon) : null,
    h('input', { ref, ...rest }),
  )
})

export interface PrimitiveSegmentedControlProps<Value extends string> {
  id: string
  value: Value
  options: readonly SegmentedControlOption<Value>[]
  onChange: (next: Value) => void
  label: string
  disabled?: boolean
  className?: string | undefined
}

type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
    || key === 'Home' || key === 'End'
}

function walkOptions<Value extends string>(
  options: readonly SegmentedControlOption<Value>[],
  from: number,
  key: WalkKey,
): SegmentedControlOption<Value> | undefined {
  const enabled = options.filter(option => option.disabled !== true)
  if (key === 'Home') return enabled[0]
  if (key === 'End') return enabled[enabled.length - 1]
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const count = options.length
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count]
    if (candidate !== undefined && candidate.disabled !== true) return candidate
  }
  return undefined
}

function FallbackSegmentedControl<Value extends string>({
  id, value, options, onChange, label, disabled = false, className,
}: PrimitiveSegmentedControlProps<Value>) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const selected = options.findIndex(option => option.value === value)

  useEffect(() => {
    const root = listRef.current
    if (root === null || typeof document === 'undefined' || !root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [value])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!isWalkKey(event.key)) return
    event.preventDefault()
    const target = walkOptions(options, selected, event.key)
    if (target !== undefined && target.value !== value) onChange(target.value)
  }

  return h(
    'div',
    {
      ref: listRef,
      role: 'tablist',
      'aria-label': label,
      'data-vcs-fallback': '',
      className: className ? `vcs-segmented-fallback ${className}` : 'vcs-segmented-fallback',
    },
    h('span', { 'aria-hidden': 'true', className: 'vcs-segmented-indicator' }),
    ...options.map(option => {
      const active = option.value === value
      return h(
        'button',
        {
          key: option.value,
          id: `${id}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'data-selected': active ? 'true' : undefined,
          'aria-controls': `${id}-${option.value}-panel`,
          tabIndex: active ? 0 : -1,
          disabled: disabled || option.disabled === true,
          title: option.title,
          onClick: () => { if (!active) onChange(option.value) },
          onKeyDown,
        },
        option.label,
      )
    }),
  )
}

/** DSH `SegmentedControl` with a WAI-ARIA tablist fallback. */
export function SegmentedControl<Value extends string>(props: PrimitiveSegmentedControlProps<Value>) {
  const RuntimeControl = resolvePrimitives()?.SegmentedControl
  if (isComponent(RuntimeControl)) {
    const Component = RuntimeControl as ComponentType<PrimitiveSegmentedControlProps<Value>>
    return h(Component, props)
  }
  return h(FallbackSegmentedControl<Value>, props)
}

export interface PrimitiveCheckboxProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string | undefined
  className?: string | undefined
  modalAutofocus?: boolean
}

/** DSH `Checkbox` with a native labeled checkbox fallback. */
export function Checkbox({
  checked, onChange, label, disabled = false, title, className, modalAutofocus = false,
}: PrimitiveCheckboxProps) {
  const RuntimeCheckbox = resolvePrimitives()?.Checkbox
  if (isComponent(RuntimeCheckbox)) {
    const Component = RuntimeCheckbox as ComponentType<PrimitiveCheckboxProps>
    return h(Component, { checked, onChange, label, disabled, title, className, modalAutofocus })
  }
  return h(
    'label',
    {
      'data-vcs-fallback': '',
      className: className ? `vcs-dialog-check ${className}` : 'vcs-dialog-check',
      title,
    },
    h('input', {
      type: 'checkbox',
      checked,
      disabled,
      'data-modal-autofocus': modalAutofocus || undefined,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        onChange(Boolean((event.target ?? event.currentTarget)?.checked))
      },
    }),
    h('span', null, label),
  )
}

export interface PrimitiveStateDotProps {
  state: StateDotState
  size?: number | undefined
  className?: string | undefined
  appearance?: 'dot' | 'step'
}

/** DSH `StateDot` with a lightweight inline indicator fallback. */
export function StateDot({ state, size, className, appearance = 'dot' }: PrimitiveStateDotProps) {
  const RuntimeDot = resolvePrimitives()?.StateDot
  if (isComponent(RuntimeDot)) {
    const Component = RuntimeDot as ComponentType<PrimitiveStateDotProps>
    return h(Component, { state, size, className, appearance })
  }
  const edge = size ?? (state === 'ongoing' ? 14 : 10)
  return h('span', {
    'data-vcs-fallback': '',
    'data-state': state,
    className: className ? `vcs-state-dot-fallback ${className}` : 'vcs-state-dot-fallback',
    style: { width: `${edge}px`, height: `${edge}px` },
    'aria-hidden': 'true',
  })
}

/** DSH search glyph (`IconSearchOutlineRegular`) with a matching 14px SVG fallback. */
export function SearchIcon({ size = 14, className }: { size?: number; className?: string }) {
  const RuntimeIcon = resolvePrimitives()?.IconSearchOutlineRegular
  if (isComponent(RuntimeIcon)) {
    const Component = RuntimeIcon as ComponentType<{ size?: number; className?: string }>
    return h(Component, { size, className })
  }
  return h(
    'svg',
    {
      className: className ? `vcs-icon ${className}` : 'vcs-icon',
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('circle', { cx: '7', cy: '7', r: '4.5', stroke: 'currentColor', strokeWidth: '1.3' }),
    h('path', { d: 'm10.5 10.5 3.2 3.2', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round' }),
  )
}

/** Map a filename to DSH's shared code-highlighting language id, or `undefined` in fallback mode. */
export function languageForPath(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined
  const fn = resolvePrimitives()?.languageForPath
  return typeof fn === 'function' ? fn(path) : undefined
}

const NOOP_HIGHLIGHTER: CodeHighlighter = () => undefined

/**
 * Bind DSH's shared lazy Shiki highlighter to one language, or degrade cleanly
 * to plain monospace text when primitives are absent.
 */
export function useCodeHighlighter(language: string | undefined): CodeHighlighter {
  const hook = resolvePrimitives()?.useCodeHighlighter
  const fallback = useCallback<CodeHighlighter>(() => undefined, [])
  if (typeof hook === 'function') return hook(language)
  return fallback ?? NOOP_HIGHLIGHTER
}
