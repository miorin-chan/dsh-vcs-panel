/**
 * The modal shell shared by branch and tag action dialogs.
 *
 * It sits over the panel, labels itself with the caller's heading, moves focus
 * to the marked control on mount, keeps Tab inside, and closes on Escape or a
 * backdrop press unless a write is already running. The caller supplies the
 * heading, body, and buttons; this component owns only the focus, dismissal,
 * and form semantics those dialogs share.
 */

import { forwardRef, useEffect, useRef } from 'react'
import type { InputHTMLAttributes, KeyboardEvent, PointerEvent, ReactNode, Ref, SelectHTMLAttributes } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'

import type { ApiFailure } from './api.js'
import { errorMessage } from './format.js'
import { Input, StateDot } from './primitives.js'
import { Button, Chevron } from './ui.jsx'

/** Elements a Tab press may land on inside the dialog. */
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** An autofocus target that may also be a text input, which can select its text. */
interface FocusTarget extends HTMLElement {
  select?: () => void
}

/** One modal dialog: its identity, dismissal, and submit handlers. */
export interface DialogProps {
  titleId: string
  title?: string
  busy: boolean
  blocked?: boolean
  error?: ApiFailure | null
  busyLabel?: string
  t?: Translate
  extraAction?: ReactNode
  cancelRef?: Ref<HTMLButtonElement>
  cancelAutofocus?: boolean
  cancelAriaDisabled?: boolean
  canSubmit?: boolean
  danger?: boolean
  confirmLabel?: string
  onCancel: () => void
  onSubmit: () => void
  children: ReactNode
  className?: string
}

/** Render one modal dialog. */
export function Dialog({
  titleId, title, busy, blocked = false, error, busyLabel, t, extraAction,
  cancelRef, cancelAutofocus = false, cancelAriaDisabled = false, canSubmit = false, danger = false, confirmLabel,
  onCancel, onSubmit, children, className = '',
}: DialogProps) {
  const rootRef = useRef<HTMLFormElement | null>(null)

  useEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const target = root.querySelector<FocusTarget>('[data-autofocus]') ?? root.querySelector<FocusTarget>(FOCUSABLE)
    target?.focus()
    if (target?.tagName === 'INPUT') target.select?.()
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!busy) onCancel()
      return
    }
    if (event.key !== 'Tab') return
    const items = Array.from(rootRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
    if (items.length === 0) return
    const index = items.findIndex(item => item === document.activeElement)
    if (event.shiftKey && index <= 0) {
      event.preventDefault()
      items[items.length - 1]?.focus()
    } else if (!event.shiftKey && (index < 0 || index === items.length - 1)) {
      event.preventDefault()
      items[0]?.focus()
    }
  }

  return (
    <div
      className="vcs-dialog-layer"
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
      onKeyDown={onKeyDown}
    >
      <form
        ref={rootRef}
        className={className ? `vcs-dialog ${className}` : 'vcs-dialog'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={event => {
          event.preventDefault()
          if (!busy) onSubmit()
        }}
      >
        {title !== undefined ? <h2 className="vcs-dialog-title" id={titleId}>{title}</h2> : null}
        {children}
        {confirmLabel !== undefined && t !== undefined ? (
          <>
            {error !== null && error !== undefined ? (
              <p className="vcs-dialog-error" role="alert">{errorMessage(t, error)}</p>
            ) : null}
            {busy && busyLabel !== undefined ? (
              <p className="vcs-dialog-busy" role="status">
                <StateDot state="ongoing" size={12} />
                {busyLabel}
              </p>
            ) : null}
            {!busy && blocked ? <p className="vcs-dialog-busy" role="status">{t('error.busy')}</p> : null}
            <div className="vcs-dialog-actions">
              {extraAction}
              <Button
                ref={cancelRef}
                variant="outline"
                size="sm"
                data-autofocus={cancelAutofocus ? '' : undefined}
                disabled={cancelAriaDisabled ? undefined : busy}
                aria-disabled={cancelAriaDisabled && busy ? true : undefined}
                onClick={cancelAriaDisabled ? () => { if (!busy) onCancel() } : onCancel}
              >
                {t('branch.cancel')}
              </Button>
              <Button
                type="submit"
                variant={danger ? 'outline' : 'primary'}
                size="sm"
                className={danger ? 'vcs-button-danger' : undefined}
                aria-disabled={!canSubmit || undefined}
                aria-busy={busy || undefined}
              >
                {confirmLabel}
              </Button>
            </div>
          </>
        ) : null}
      </form>
    </div>
  )
}

/** Styled select control with its trailing chevron inside a dialog. */
export function DialogSelect({
  selectRef, className = '', children, ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { selectRef?: Ref<HTMLSelectElement> }) {
  return (
    <span className="vcs-dialog-select">
      <select ref={selectRef} className={className ? `vcs-dialog-input ${className}` : 'vcs-dialog-input'} {...props}>{children}</select>
      <span className="vcs-dialog-select-caret" aria-hidden="true"><Chevron open /></span>
    </span>
  )
}

/** Styled single-line identifier input inside a dialog, backed by DSH's `Input` primitive. */
export const DialogTextInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement> & { autoFocusTarget?: boolean }
>(function DialogTextInput({ autoFocusTarget = false, className = '', ...props }, ref) {
  return (
    <Input
      ref={ref}
      className={className ? `vcs-dialog-input-wrap ${className}` : 'vcs-dialog-input-wrap'}
      type="text"
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      data-autofocus={autoFocusTarget ? '' : undefined}
      {...props}
    />
  )
})
