/**
 * Small controls owned by the version control panel.
 *
 * Shared UI atoms (`Button`, `Input`, `SegmentedControl`, `Checkbox`,
 * `StateDot`, `SearchIcon`) delegate to DSH's runtime
 * `@deepseek-ai/dsh-client-ui-primitives` via `./primitives.js` with
 * token-styled local fallbacks; panel-specific badges, sync controls, and
 * domain icons live here.
 */

import { forwardRef, useEffect, useRef } from 'react'
import type { MouseEventHandler, PointerEvent as ReactPointerEvent, ReactNode, SVGProps } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { VcsRef } from '../lib/log.js'

import { formatCount } from './format.js'
import { anchorMenuPoint, isContextMenuKey } from './keys.js'
import { Button as PrimitiveButton, type PrimitiveButtonProps } from './primitives.js'
import { motionAt, PERIOD, REDUCED_PERIOD, segmentEasing, startTurning, stopTurning } from './turning.js'
import type { Motion } from './turning.js'

/** Added/deleted counts in the diff colors; zero sides are left out. */
export function LineStat({ added, deleted, locale }: { added: number; deleted: number; locale?: string }) {
  return (
    <>
      {added > 0 ? <span className="vcs-add">+{formatCount(added, locale)}</span> : null}
      {deleted > 0 ? <span className="vcs-del">−{formatCount(deleted, locale)}</span> : null}
    </>
  )
}

/** Shared 16x16 SVG wrapper for panel icons. */
function Icon({ children, className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg className={className ? `vcs-icon ${className}` : 'vcs-icon'} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      {children}
    </svg>
  )
}

/** The added lines in untracked text, shown muted beside the tracked diff totals. */
export function UntrackedStat({ added = 0, t, locale }: { added?: number | null; t: Translate; locale?: string }) {
  if (added === 0) return null
  const formatted = added === null ? '…' : formatCount(added, locale)
  const label = added === null
    ? t('changes.untrackedLinesUnavailable')
    : t('changes.untrackedLines', { count: formatted })
  return (
    <span className="vcs-dim vcs-untracked-stat" title={label}>
      <span aria-hidden="true">+{formatted}</span>
      <span className="vcs-sr-only">{label}</span>
    </span>
  )
}

/** A text button backed by DSH's `Button` primitive. */
export type ButtonProps = PrimitiveButtonProps

/** A square icon-only button. */
export interface IconButtonProps {
  /** The button's accessible name. */
  label: string
  children?: ReactNode
  onClick?: MouseEventHandler<HTMLButtonElement>
  disabled?: boolean
  tabIndex?: number
  /** Unavailable, but still focusable so its explanation can be read. */
  ariaDisabled?: boolean
  /** Ignore clicks while work runs, keeping focus and full contrast. */
  busy?: boolean
  title?: string
  /** Toggle state, announced as `aria-pressed`. */
  pressed?: boolean
  /** Extra explanation for assistive technology. */
  description?: string
  className?: string
}

/** The turning state of one icon. */
export interface TurningProps {
  turning: boolean
  /** Angle spacing at rest; 180 for a symmetric pair of arrows. */
  restEvery?: number
  children?: ReactNode
}

/**
 * The reference kind a badge states. `head` is the detached-HEAD marker a log
 * row or the commit header shows beside the other refs.
 */
export type RefKind = VcsRef['kind'] | 'stash'

/** One reference as a badge renders it. */
export interface RefView {
  kind: RefKind
  name: string
  /** Whether the branch is the checked-out one. */
  current?: boolean
  /** The remote part of a split remote-branch reference. */
  remote?: string
  /** The branch part of a split remote-branch reference. */
  branch?: string
}

/** Pointer position and cancellation hooks handed to a reference action. */
export interface RefActivation {
  readonly clientX: number
  readonly clientY: number
  preventDefault(): void
  stopPropagation(): void
}

/** A badge that opens the shared ref menu instead of the browser's context menu. */
export interface RefBadgeProps {
  reference: RefView
  /** Open the menu from a context menu or keyboard event. */
  onRefContextMenu?: (reference: RefView, event: RefActivation) => void
  /** Open the menu from a click, handing the caller the pointer origin. */
  onRefActivate?: (reference: RefView, point: RefActivation, target: HTMLElement) => void
}

/** The cancellation hooks an action receives alongside the pointer origin. */
interface RefCancellation {
  preventDefault(): void
  stopPropagation(): void
}

/** The working-copy marker shared by every checked workspace. */
export interface WorkingCopyBadgeProps {
  labels: readonly string[]
  title: string
}

/** A text button backed by DSH's `Button` primitive (`outline`/`sm` by default). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { children, variant = 'outline', size = 'sm', icon, disabled = false, className = '', ...rest },
  ref,
) {
  return (
    <PrimitiveButton
      ref={ref}
      variant={variant}
      size={size}
      icon={icon}
      className={className ? `vcs-button ${className}` : 'vcs-button'}
      disabled={disabled}
      {...rest}
    >
      {children}
    </PrimitiveButton>
  )
})

/**
 * A square icon-only button; `label` is its accessible name. A toggle passes
 * `pressed` so assistive technology hears the choice that is on. A `busy`
 * button ignores clicks while its work runs but keeps focus and full contrast
 * (`aria-disabled` rather than `disabled`).
 */
export function IconButton({ label, children, onClick, disabled = false, tabIndex, ariaDisabled = false, busy = false, title, pressed, description, className = '' }: IconButtonProps) {
  return (
    <button
      type="button"
      className={`vcs-icon-button ${className}`.trim()}
      aria-label={label}
      tabIndex={tabIndex}
      aria-pressed={pressed}
      aria-description={description}
      aria-busy={busy ? 'true' : undefined}
      aria-disabled={busy || ariaDisabled ? 'true' : undefined}
      title={title ?? label}
      onClick={busy || ariaDisabled ? undefined : onClick}
      disabled={disabled}
    >
      {children}
    </button>
  )
}

/** Milliseconds per turn, slower when the system asks for reduced motion. */
function turnPeriod(): number {
  const reduced = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  return reduced ? REDUCED_PERIOD : PERIOD
}

/** One rotation keyframe. */
function rotation(angle: number): { transform: string } {
  return { transform: `rotate(${angle}deg)` }
}

/** Play a motion from `start` on the element's timeline. */
function playMotion(element: HTMLSpanElement, motion: Motion, start: number): Animation[] {
  const animations: Animation[] = []
  if (motion.kind === 'gliding') {
    const { glide } = motion
    animations.push(element.animate([rotation(glide.from), rotation(glide.to)], {
      duration: glide.duration,
      easing: segmentEasing(glide),
    }))
  } else {
    const { spinUp, period } = motion
    animations.push(element.animate([rotation(spinUp.from), rotation(spinUp.to)], {
      duration: spinUp.duration,
      easing: segmentEasing(spinUp),
      fill: 'forwards',
    }))
    // Starts where the spin-up ends; created later, so it wins from then on.
    animations.push(element.animate([rotation(spinUp.to), rotation(spinUp.to + 360)], {
      duration: period,
      delay: spinUp.duration,
      iterations: Infinity,
    }))
  }
  // Both clocks read the same timeline, so the motion picks up exactly where
  // the previous one was in the last painted frame.
  for (const animation of animations) animation.startTime = start
  return animations
}

/** The motion on screen: its stretches, start time, and running animations. */
interface PlayingMotion {
  motion: Motion
  start: number
  animations: Animation[]
}

/**
 * Wrap an icon that turns while `turning` is true. It speeds up from rest
 * and, when the work ends, glides on to the next angle where it looks as it
 * does at rest; `restEvery` is that angle's spacing, 180 for a symmetric pair
 * of arrows. See `turning.js`.
 */
export function Turning({ turning, restEvery = 360, children }: TurningProps) {
  const elementRef = useRef<HTMLSpanElement | null>(null)
  const playingRef = useRef<PlayingMotion | null>(null)

  useEffect(() => {
    const element = elementRef.current
    if (element === null || typeof element.animate !== 'function') return
    const timeline = element.ownerDocument?.timeline
    const now = typeof timeline?.currentTime === 'number' ? timeline.currentTime : performance.now()
    const playing = playingRef.current
    const state = playing === null ? { angle: 0, speed: 0 } : motionAt(playing.motion, now - playing.start)
    const motion = turning ? startTurning(state, turnPeriod()) : stopTurning(state, restEvery)
    if (playing !== null) for (const animation of playing.animations) animation.cancel()
    playingRef.current = motion === null ? null : { motion, start: now, animations: playMotion(element, motion, now) }
  }, [turning, restEvery])

  useEffect(() => () => {
    const playing = playingRef.current
    if (playing !== null) for (const animation of playing.animations) animation.cancel()
    playingRef.current = null
  }, [])

  return <span ref={elementRef} className="vcs-turning">{children}</span>
}

/**
 * One ref badge; kind decides its color. The branch HEAD points to takes the
 * HEAD color and reads as git's `HEAD -> name`, so one badge carries both.
 * A branch, remote-branch, or tag badge that receives `onRefContextMenu` is
 * an actions target: it opens the shared menu instead of the browser's context
 * menu. A remote badge is only actionable when the log attached its split
 * remote and branch names.
 * The prop is `reference`, not `ref`: this client runs on React 18, where
 * `ref` is reserved and never reaches a function component's props.
 */
export function RefBadge({ reference, onRefContextMenu, onRefActivate }: RefBadgeProps) {
  const current = reference.current === true
  const remote = reference.kind === 'remote'
    && typeof reference.remote === 'string' && typeof reference.branch === 'string'
  const actionableKind = reference.kind === 'branch' || reference.kind === 'tag' || reference.kind === 'stash' || remote
  const interactive = actionableKind && typeof onRefActivate === 'function'
  const contextOnly = actionableKind && !interactive && typeof onRefContextMenu === 'function'
  const title = current ? `HEAD -> ${reference.name}` : reference.name
  const tone = current ? 'head' : reference.kind
  const dataKind = reference.kind === 'stash' ? 'stash' : undefined

  if (interactive) {
    const openFrom = (target: HTMLElement, event: RefCancellation) => {
      onRefActivate(reference, {
        ...anchorMenuPoint(target),
        preventDefault() { event?.preventDefault?.() },
        stopPropagation() { event?.stopPropagation?.() },
      }, target)
    }
    return (
      <button
        type="button"
        className={`vcs-ref vcs-ref-button vcs-ref-${tone}`}
        title={title}
        data-kind={dataKind}
        aria-haspopup="menu"
        data-ref-actions="true"
        onClick={event => { openFrom(event.currentTarget, event) }}
        onContextMenu={event => { onRefActivate(reference, event, event.currentTarget) }}
        onKeyDown={event => {
          if (!isContextMenuKey(event)) return
          openFrom(event.currentTarget, event)
        }}
      >
        {reference.name}
      </button>
    )
  }

  return (
    <span
      className={`vcs-ref vcs-ref-${tone}`}
      title={title}
      data-kind={dataKind}
      data-ref-actions={contextOnly ? 'true' : undefined}
      onContextMenu={contextOnly
        ? event => { onRefContextMenu(reference, event) }
        : undefined}
    >
      {reference.name}
    </span>
  )
}

/** Bounded ref badge row with a `+N` overflow indicator. */
export function RefBadgeList({
  refs, limit, separator = ', ', onRefContextMenu, t,
}: {
  refs: readonly RefView[]
  limit: number
  separator?: string
  onRefContextMenu?: RefBadgeProps['onRefContextMenu']
  t: Translate
}) {
  return (
    <>
      {refs.slice(0, limit).map(reference => (
        <RefBadge key={`${reference.kind}:${reference.name}`} reference={reference} onRefContextMenu={onRefContextMenu} />
      ))}
      {refs.length > limit ? (
        <span
          className="vcs-ref vcs-ref-more"
          title={t('timeline.moreRefs', { refs: refs.slice(limit).map(reference => reference.name).join(separator) })}
        >
          +{refs.length - limit}
        </span>
      ) : null}
    </>
  )
}

/** Vertical drag and keyboard divider between adjacent panel columns. */
export function PaneResizer({
  className, label, value, min, max, onResize, stopKeyPropagation = false,
}: {
  className: string
  label: string
  value: number
  min: number
  max: number
  onResize: (width: number) => void
  stopKeyPropagation?: boolean
}) {
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  const clamp = (next: number) => Math.min(max, Math.max(min, Math.round(next)))
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // A synthetic or already-released pointer simply skips capture.
    }
    dragRef.current = { x: event.clientX, width: value }
  }
  const stopResize = (): void => { dragRef.current = null }
  return (
    <div
      className={className}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={startResize}
      onPointerMove={event => {
        if (dragRef.current !== null) onResize(clamp(dragRef.current.width + event.clientX - dragRef.current.x))
      }}
      onPointerUp={stopResize}
      onPointerCancel={stopResize}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        if (stopKeyPropagation) event.stopPropagation()
        onResize(clamp(value + (event.key === 'ArrowLeft' ? -16 : 16)))
      }}
    />
  )
}

/** A working-copy commit may be shared by more than one checked workspace. */
export function WorkingCopyBadge({ labels, title }: WorkingCopyBadgeProps) {
  if (labels.length === 0) return null
  return (
    <span className="vcs-working-badge" title={`${title}: ${labels.join(', ')}`}>
      <span className="vcs-working-badge-label">{labels[0]}</span>
      {labels.length > 1 ? <span>+{labels.length - 1}</span> : null}
    </span>
  )
}

/** Git branch glyph. */
export function BranchIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <circle cx="4.5" cy="4" r="1.8" />
      <circle cx="4.5" cy="12" r="1.8" />
      <circle cx="11.5" cy="6" r="1.8" />
      <path d="M4.5 5.8v4.4M11.5 7.8c0 2-2 2.4-4.2 3.2" strokeLinecap="round" />
    </Icon>
  )
}

/** Refresh arrow. */
export function RefreshIcon() {
  return (
    <Icon>
      <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6v2.8h-2.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Two arrows chasing each other: the branch and its upstream trading commits. */
export function SyncIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8a5 5 0 0 1 9.33-2.5M12.6 2.7v2.9H9.7" />
      <path d="M13 8a5 5 0 0 1-9.33 2.5M3.4 13.3v-2.9h2.9" />
    </Icon>
  )
}

/** Ahead/behind counts as two small arrows; zero sides are left out. */
export function AheadBehind({ ahead, behind }: { ahead: number; behind: number }) {
  return (
    <>
      {ahead > 0 ? <span className="vcs-ahead"><Arrow up />{ahead}</span> : null}
      {behind > 0 ? <span className="vcs-behind"><Arrow />{behind}</span> : null}
    </>
  )
}

/** A sync control for either a branch or the overview's entire repository list. */
export type SyncButtonProps = ({ all?: false; upstream: string | null } | { all: true }) & {
  ahead: number
  behind: number
  /** The sync or remote transfer and any refresh it starts are running. */
  syncing: boolean
  /** Localized active-operation label while `syncing` is true. */
  busyLabel?: string
  /** Localized reason another write keeps the sync from starting now. */
  blocked?: string
  onSync: () => void
  /** Open the sync context menu on right-click or `Shift+F10` / `ContextMenu`. */
  onMenu?: (point: { readonly clientX: number; readonly clientY: number }, element: HTMLElement) => void
  className?: string
  tabIndex?: number
  t: Translate
  locale?: string
}

/**
 * The sync control: icon plus the counts it would settle. The header,
 * overview rows, and tiled column headers share it.
 *
 * It stays focusable while unavailable or running (`aria-disabled` rather
 * than `disabled`), so keyboard focus is not dropped mid-sync, the reason
 * it is unavailable remains readable, and right-click / `Shift+F10` can open
 * its context menu for fetch, pull, pull-rebase, or push.
 */
export function SyncButton(props: SyncButtonProps) {
  const { ahead, behind, syncing, busyLabel, blocked, onSync, onMenu, className, tabIndex, t, locale } = props
  const available = props.all || props.upstream !== null
  const counts = { ahead: formatCount(ahead, locale), behind: formatCount(behind, locale) }
  const label = props.all ? t('all.sync', counts) : props.upstream === null ? t('top.syncNoUpstream')
    : t('top.syncLabel', { upstream: props.upstream, ...counts })
  const inert = syncing || !available || blocked !== undefined
  const title = syncing
    ? (busyLabel ?? t('top.syncing'))
    : blocked ?? (available ? `${label}\n${t('top.syncHint')}` : onMenu !== undefined ? `${label}\n${t('top.syncMenuHint')}` : label)
  return (
    <button
      type="button"
      className={className === undefined ? 'vcs-sync' : `vcs-sync ${className}`}
      tabIndex={tabIndex}
      aria-label={label}
      aria-disabled={inert ? 'true' : undefined}
      aria-busy={syncing ? 'true' : undefined}
      aria-description={syncing ? undefined : blocked}
      title={title}
      onClick={() => { if (!inert) onSync() }}
      onContextMenu={onMenu === undefined ? undefined : event => {
        event.preventDefault()
        event.stopPropagation()
        onMenu(event, event.currentTarget)
      }}
      onKeyDown={onMenu === undefined ? undefined : event => {
        if (!isContextMenuKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        onMenu(anchorMenuPoint(event.currentTarget), event.currentTarget)
      }}
    >
      {/* The icon itself turns while the sync runs; the bar under the header announces it. */}
      <Turning turning={syncing} restEvery={180}><SyncIcon /></Turning>
      <AheadBehind ahead={ahead} behind={behind} />
    </button>
  )
}

/** Chevron pointing right (collapsed) or down (expanded). */
export function Chevron({ open }: { open?: boolean }) {
  return (
    <svg className="vcs-chevron" viewBox="0 0 12 12" aria-hidden="true" data-open={open ? 'true' : undefined}>
      <path d="M4 2.5 8 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Outward chevrons for expanded diffs, inward chevrons for the folded list. */
export function FoldIcon({ expanded }: { expanded?: boolean }) {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {!expanded ? (
        <>
          <path d="M4.5 2.5 8 6l3.5-3.5" />
          <path d="M4.5 13.5 8 10l3.5 3.5" />
          <path d="M3 8h10" />
        </>
      ) : (
        <>
          <path d="M4.5 6 8 2.5 11.5 6" />
          <path d="M4.5 10 8 13.5 11.5 10" />
        </>
      )}
    </Icon>
  )
}

/** Back arrow used by the narrow single-column layout. */
export function BackIcon() {
  return (
    <Icon>
      <path d="M10.5 3 5.5 8l5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Copy glyph. */
export function CopyIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="6" y="6" width="7" height="8" rx="1.4" />
      <path d="M10 6V4.4A1.4 1.4 0 0 0 8.6 3H4.4A1.4 1.4 0 0 0 3 4.4v6.2A1.4 1.4 0 0 0 4.4 12H6" />
    </Icon>
  )
}

/**
 * Two columns: the layout toggle of the diff stream, from DSH's
 * `compare-split-outline` icon.
 */
export function CompareSplitIcon({ split }: { split?: boolean }) {
  return (
    <Icon data-unified={split ? undefined : ''} stroke="currentColor" strokeWidth="1">
      <path d="M6 1.5H2.5C1.94772 1.5 1.5 1.94772 1.5 2.5V13.5C1.5 14.0523 1.94772 14.5 2.5 14.5H6C6.55228 14.5 7 14.0523 7 13.5V2.5C7 1.94772 6.55228 1.5 6 1.5Z" />
      <path d="M13.5 1.5H10C9.44772 1.5 9 1.94772 9 2.5V13.5C9 14.0523 9.44772 14.5 10 14.5H13.5C14.0523 14.5 14.5 14.0523 14.5 13.5V2.5C14.5 1.94772 14.0523 1.5 13.5 1.5Z" />
    </Icon>
  )
}

/** A list shown in one block or in two blocks by index state. */
export function StagingLayoutIcon({ merged }: { merged?: boolean }) {
  return (
    <Icon stroke="currentColor" strokeWidth="1.1">
      {merged ? <rect x="2" y="2" width="12" height="12" rx="1.5" /> : <>
        <rect x="2" y="1.5" width="12" height="5.25" rx="1.25" />
        <rect x="2" y="9.25" width="12" height="5.25" rx="1.25" />
      </>}
      <path d={merged ? 'M5 5h6M5 8h6M5 11h6' : 'M5 4.1h6M5 11.9h6'} strokeLinecap="round" />
    </Icon>
  )
}

/** Pane with a left column that fills while its companion view is active. */
function SidebarPaneIcon({ filled, fillOpacity }: { filled?: boolean; fillOpacity: number }) {
  return (
    <Icon>
      {filled ? <rect x="2" y="3" width="4" height="10" rx="0.6" fill="currentColor" opacity={fillOpacity} /> : null}
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1" />
      <path d="M6.5 2.5v11" stroke="currentColor" strokeWidth="1" />
    </Icon>
  )
}

/** The left column is filled while the timeline stands beside the changes. */
export function TimelineBesideIcon({ beside }: { beside?: boolean }) {
  return <SidebarPaneIcon filled={beside} fillOpacity={0.4} />
}

/** A pane with a column at its left edge, filled while the overview is open. */
export function OverviewIcon({ open }: { open?: boolean }) {
  return <SidebarPaneIcon filled={open} fillOpacity={0.55} />
}

/** Stacked repositories in the overview's aggregate row. */
export function AllRepositoriesIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="5.5" y="2" width="8.5" height="7.5" rx="1.4" />
      <rect x="3.8" y="4.2" width="8.5" height="7.5" rx="1.4" fill="var(--dsw-alias-bg-base)" />
      <rect x="2" y="6.5" width="8.5" height="7.5" rx="1.4" fill="var(--dsw-alias-bg-base)" />
    </Icon>
  )
}

/** Open the same entry in the repository's timeline. */
export function OpenRepositoryIcon() {
  return (
    <Icon>
      <path d="M4 12 12 4m-5 0h5v5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** A read-only scope. */
export function LockIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.4" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </Icon>
  )
}

/** Three columns side by side: the repositories tiled. */
export function TileIcon() {
  return (
    <Icon>
      {[1.5, 6.2, 10.9].map(x => (
        <rect key={x} x={x} y="2.5" width="3.6" height="11" rx="1" stroke="currentColor" strokeWidth="1" />
      ))}
    </Icon>
  )
}

/** Wrapped line from DSH's `wrap-fill` icon. */
export function WrapIcon() {
  return (
    <Icon>
      <path
        d="M10.9999 8C10.9999 6.89543 10.1046 6 9 6H4.5V5H9C10.6568 5 11.9999 6.34315 11.9999 8C11.9999 9.65685 10.6568 11 9 11H6.20703L6.85351 11.6465L6.14648 12.3535L4.64652 10.8536C4.45126 10.6583 4.45126 10.3417 4.64652 10.1464L6.14648 8.64648L6.85351 9.35352L6.20703 10H9C10.1046 10 10.9999 9.10457 10.9999 8Z"
        fill="currentColor"
      />
      <path d="M2 15H1V1H2V15Z" fill="currentColor" />
      <path d="M15 15H14V1H15V15Z" fill="currentColor" />
    </Icon>
  )
}

/** Unwrapped line from DSH's `nowrap-fill` icon. */
export function NowrapIcon() {
  return (
    <Icon>
      <path d="M2 15H1V1H2V15Z" fill="currentColor" />
      <path
        d="M12.3535 7.64645C12.5487 7.84171 12.5487 8.15829 12.3535 8.35355L9.85352 10.8535L9.14648 10.1465L10.793 8.5H3.5V7.5H10.793L9.14648 5.85352L9.85352 5.14648L12.3535 7.64645Z"
        fill="currentColor"
      />
      <path d="M15 15H14V1H15V15Z" fill="currentColor" />
    </Icon>
  )
}

/**
 * Gear for the repository settings action, from DSH's `settings-outline`
 * icon (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol
 * `dsw-icon-settings-outline-regular`).
 */
export function SettingsIcon() {
  return (
    <Icon stroke="currentColor">
      <path d="M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z" />
      <path
        d="M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z"
        strokeMiterlimit="10"
      />
    </Icon>
  )
}

/**
 * Plus for a create action, from DSH's `plus-outline` icon
 * (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol `dsw-icon-plus-outline-regular`).
 */
export function PlusIcon() {
  return <Icon><path d="M8 2V14M2 8H14" stroke="currentColor" /></Icon>
}

/**
 * Three dots for a row's actions menu, from DSH's `ellipsis-outline` icon
 * (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol `dsw-icon-ellipsis-outline-regular`).
 */
export function MoreIcon() {
  return (
    <Icon>
      <circle cx="3" cy="8" r="1" fill="currentColor" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
      <circle cx="13" cy="8" r="1" fill="currentColor" />
    </Icon>
  )
}

/** Check glyph. */
export function CheckIcon() {
  return (
    <Icon>
      <path d="m3.5 8.5 3 3 6-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Save the working changes into a stash. */
export function StashIcon() {
  return (
    <Icon>
      <path d="M8 2v7M5.4 6.4 8 9l2.6-2.6M2.5 9.5v3.8h11V9.5"
        stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Compact funnel glyph marking a narrowed history range on the worktree trigger. */
export function FilterIcon() {
  return (
    <Icon className="vcs-filter-icon">
      <path d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5Z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Arrow used for ahead/behind counts. */
export function Arrow({ up = false }: { up?: boolean }) {
  return (
    <svg className="vcs-arrow" viewBox="0 0 8 8" aria-hidden="true" data-up={up ? 'true' : undefined}>
      <path d="M4 1.5v5M1.8 4.4 4 6.6l2.2-2.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
