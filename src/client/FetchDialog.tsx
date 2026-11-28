import { useEffect, useState } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import { failureOf, type Api, type ApiFailure, type RemotesAnswer } from './api.js'
import type { FetchDialogRequest } from './useRepoActions.js'
import { Dialog } from './Dialog.jsx'
import { errorMessage, formatPlural } from './format.js'
import { Chevron } from './ui.jsx'

interface FetchDialogProps {
  request: FetchDialogRequest
  api: Api
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onConfirm: (remote: string) => void
  t: Translate
  locale?: string
}

export function FetchDialog({ request, api, error, busy, blocked, onCancel, onConfirm, t, locale }: FetchDialogProps) {
  const [result, setResult] = useState<{ answer: RemotesAnswer } | { error: ApiFailure } | null>(null)
  const [choice, setChoice] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void api.remotes(request.repo, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      const remotes = Array.isArray(answer.remotes) ? [...new Set(answer.remotes.filter(name => typeof name === 'string' && name !== ''))] : []
      setResult({ answer: { remotes, truncated: answer.truncated === true } })
    }, error => {
      if (!controller.signal.aborted) setResult({ error: failureOf(error) })
    })
    return () => { controller.abort() }
  }, [api, request.repo])

  const remotes = result !== null && 'answer' in result ? result.answer : null
  const remote = choice ?? (remotes?.remotes.length === 1 ? remotes.remotes[0] : '')
  const loadError = result !== null && 'error' in result ? result.error : null
  const canSubmit = !busy && !blocked && remote !== ''

  return (
    <Dialog
      titleId="vcs-fetch-dialog-title"
      busy={busy}
      onCancel={onCancel}
      onSubmit={() => { if (canSubmit) onConfirm(remote) }}
    >
      <h2 className="vcs-dialog-title" id="vcs-fetch-dialog-title">{t('fetch.title')}</h2>
      <p className="vcs-dialog-text">{t('fetch.description', { name: request.name })}</p>
      {!remotes?.remotes.length ? null : (
        <>
          <label className="vcs-dialog-label" htmlFor="vcs-fetch-remote">{t('tag.remote')}</label>
          <span className="vcs-dialog-select">
            <select
              id="vcs-fetch-remote"
              className="vcs-dialog-input"
              value={remote}
              disabled={busy}
              onChange={event => { setChoice(event.currentTarget.value) }}
            >
              {remotes.remotes.length > 1 ? <option value="" disabled>{t('fetch.chooseRemote')}</option> : null}
              {remotes.remotes.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
            <span className="vcs-dialog-select-caret" aria-hidden="true"><Chevron open /></span>
          </span>
        </>
      )}
      {result === null ? <p className="vcs-dialog-busy" role="status">{t('tag.remotesLoading')}</p> : null}
      {loadError === null ? null : <p className="vcs-dialog-error" role="alert">{errorMessage(t, loadError)}</p>}
      {remotes?.remotes.length === 0 ? <p className="vcs-dialog-warning" role="status">{t('tag.noRemotes')}</p> : null}
      {remotes?.truncated ? <p className="vcs-dialog-busy">{formatPlural(t, 'tag.remotesTruncated', remotes.remotes.length, locale)}</p> : null}
      {error === null ? null : <p className="vcs-dialog-error" role="alert">{errorMessage(t, error)}</p>}
      {busy || blocked ? <p className="vcs-dialog-busy" role="status">{t(busy ? 'fetch.working' : 'error.busy')}</p> : null}
      <div className="vcs-dialog-actions">
        <button type="button" className="vcs-button" data-autofocus="" disabled={busy} onClick={onCancel}>{t('branch.cancel')}</button>
        <button type="submit" className="vcs-button" aria-disabled={!canSubmit || undefined} aria-busy={busy || undefined}>
          {t('fetch.action')}
        </button>
      </div>
    </Dialog>
  )
}
