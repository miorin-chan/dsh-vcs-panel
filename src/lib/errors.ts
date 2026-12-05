/**
 * Stable route errors: one code for the client to branch on and one HTTP status
 * for the transport to send. Messages are written for a browser: they never
 * carry a host absolute path, a raw backend command, or a stack trace.
 */

import type { StashBlockInfo, StashPaths } from './stash-types.js'

/** The status the transport sends for each stable error code. */
export const ERROR_STATUS = Object.freeze({
  'bad-request': 400,
  'no-session': 409,
  'no-cwd': 409,
  'not-a-repo': 400,
  'repository-path-unavailable': 400,
  'repository-config-invalid': 400,
  'repository-config-conflict': 409,
  'repository-config-write-failed': 500,
  'vcs-missing': 503,
  'not-found': 404,
  timeout: 503,
  'output-too-large': 413,
  internal: 500,
  // The write routes: sync, branch/remote-branch, tag, and commit actions.
  forbidden: 403,
  busy: 409,
  'no-upstream': 409,
  'no-remote': 409,
  'multiple-remotes': 409,
  diverged: 409,
  'pull-blocked': 409,
  'remote-failed': 502,
  'fetch-refspec-unsupported': 400,
  'switch-blocked': 409,
  'switch-failed': 409,
  'branch-invalid': 400,
  'branch-exists': 409,
  'branch-not-fast-forward': 409,
  'branch-unmerged': 409,
  'branch-in-use': 409,
  'merge-blocked': 409,
  'rebase-blocked': 409,
  'branch-failed': 409,
  // The tag and commit actions.
  'tag-invalid': 400,
  'tag-exists': 409,
  'tag-missing': 404,
  'checkout-blocked': 409,
  'commit-not-on-branch': 409,
  'commit-conflict': 409,
  'commit-blocked': 409,
  'commit-failed': 409,
  'stash-missing': 404,
  'stash-empty': 409,
  'stash-blocked': 409,
  'stash-conflict': 409,
  'stash-failed': 409,
  'remote-missing': 409,
  'remote-branch-missing': 409,
  'tag-push-failed': 502,
  'tag-failed': 409,
  'stale-diff': 409,
  'staging-unsupported': 409,
  'staging-failed': 409,
  'stage-history-stale': 409,
  'stage-history-unavailable': 409,
  'stage-history-busy': 409,
  'worktree-path-invalid': 400,
  'worktree-revision-invalid': 400,
  'worktree-protected': 409,
  'worktree-in-use': 409,
  'worktree-locked': 409,
  'worktree-dirty': 409,
  'worktree-unreferenced': 409,
  'worktree-unsupported': 409,
  'worktree-exists': 409,
  'worktree-stale': 409,
  'worktree-failed': 409,
  'worktree-partial': 409,
})

/** One stable error code: a key of {@link ERROR_STATUS}. */
export type VcsErrorCode = keyof typeof ERROR_STATUS

/** Whether an arbitrary string names one of the stable codes. */
function isCode(code: string): code is VcsErrorCode {
  return Object.hasOwn(ERROR_STATUS, code)
}

/** Responses are read per request; a cached copy would show stale state. */
const NO_STORE = Object.freeze({ 'cache-control': 'no-store' })

/** One route failure the wrapper can translate into its JSON shape. */
export class VcsError extends Error {
  /** The stable code the client branches on. */
  readonly code: VcsErrorCode
  /** The redacted diagnostic for the Host log; never sent to the browser. */
  readonly detail?: string

  /**
   * @param code - one of the keys of {@link ERROR_STATUS}.
   * @param message - browser-safe explanation.
   * @param detail - redacted diagnostic for the Host log; never sent to the browser.
   */
  constructor(code: string, message: string, detail?: string) {
    super(message)
    this.name = 'VcsError'
    this.code = isCode(code) ? code : 'internal'
    if (typeof detail === 'string' && detail !== '') this.detail = detail
  }
}

/** Stash failures that can identify paths without exposing Git's diagnostic. */
export class StashWriteError extends VcsError {
  readonly fields: StashBlockInfo | StashPaths

  constructor(code: 'stash-blocked', fields: StashBlockInfo)
  constructor(code: 'stash-conflict', fields: StashPaths, detail?: string)
  constructor(code: 'stash-blocked' | 'stash-conflict', fields: StashBlockInfo | StashPaths, detail?: string) {
    super(code, code === 'stash-blocked' ? 'The stash action is blocked by local repository state.'
      : 'The stash apply left conflicts in the working tree. The stash was kept.', detail)
    this.fields = fields
  }
}

/** An abbreviation for a bad-request failure. */
export function badRequest(message: string): VcsError {
  return new VcsError('bad-request', message)
}

/** An abbreviation for a missing-resource failure. */
export function notFound(message: string): VcsError {
  return new VcsError('not-found', message)
}

/** An abbreviation for a stdout-overflow failure. */
export function outputTooLarge(): VcsError {
  return new VcsError('output-too-large', 'The command output exceeded the size limit for this view.')
}

/** An abbreviation for a command that outlived its deadline. */
export function timeoutError(): VcsError {
  return new VcsError('timeout', 'The command took too long to answer.')
}

/** The abort error a cancelled request keeps instead of becoming a JSON answer. */
export function abortError(): DOMException {
  return new DOMException('The request was aborted.', 'AbortError')
}

/** Whether a parsed JSON value is a non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a caught failure is an `AbortError`. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

/** The string `code` field a caught failure carries, when it has one. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** The diagnostic text of a caught failure. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * A JSON success answer.
 * @param value - the payload.
 * @param status - the HTTP status.
 * @returns the response.
 */
export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: NO_STORE })
}

/**
 * Translate one failure into the stable `{ error: { code, message } }` shape.
 * Unknown failures collapse to `internal`; their own text stays in the log.
 * @param error - the caught failure.
 * @returns the JSON error answer.
 */
export function errorResponse(error: unknown): Response {
  const code: VcsErrorCode = error instanceof VcsError ? error.code : 'internal'
  const message = error instanceof VcsError
    ? error.message
    : 'The version control request could not be completed.'
  return json({ error: { code, message, ...(error instanceof StashWriteError ? error.fields : {}) } }, ERROR_STATUS[code])
}
