import { badRequest, outputTooLarge, VcsError } from './errors.js'
import { REMOTE_TIMEOUT_MS } from './command.js'
import type { GitRunner } from './git.js'
import { configValue, readBranchUpstream, redactDetail, UNSAFE_NAME } from './git-utils.js'

export type FetchMode = 'auto' | 'manual'

/** Total deadline for an admitted background fetch, including config checks. */
export const AUTO_FETCH_TIMEOUT_MS = 15_000

/** Pick a configured remote even before its upstream ref has been fetched. */
export async function selectGitFetchRemote(
  git: GitRunner, root: string, requested: string | undefined, signal: AbortSignal,
): Promise<string | undefined> {
  const options = { cwd: root, signal }
  const listed = await git.ok(['remote'], options)
  const remotes = listed.stdout.split('\n').filter(Boolean)
  async function usable(remote: string): Promise<boolean> {
    if (remote === '.' || !remotes.includes(remote) || remote.length > 255 || /\s/u.test(remote) || UNSAFE_NAME.test(remote)) return false
    return (await git.run(['check-ref-format', `refs/remotes/${remote}/dsh-fetch`], options)).exitCode === 0
  }

  if (requested !== undefined) {
    if (!await usable(requested)) throw badRequest('remote must name a configured remote.')
    return requested
  }
  const head = await git.run(['symbolic-ref', '-q', 'HEAD'], options)
  if (head.lossy) throw outputTooLarge()
  const ref = head.exitCode === 0 ? head.stdout.trim() : ''
  if (ref.startsWith('refs/heads/')) {
    const upstream = await readBranchUpstream(git, root, ref.slice('refs/heads/'.length), signal).catch(error => {
      if (error instanceof VcsError && error.code === 'no-upstream') return undefined
      throw error
    })
    if (upstream !== undefined && await usable(upstream.remote)) return upstream.remote
  }
  return remotes.length === 1 && await usable(remotes[0]) ? remotes[0] : undefined
}

/** Reject forced remote helpers and nonstandard URL transports even after URL rewriting. */
async function requireBackgroundTransport(git: GitRunner, root: string, remote: string, signal: AbortSignal) {
  const options = { cwd: root, signal }
  const [url, helper] = await Promise.all([
    git.run(['remote', 'get-url', '--', remote], options),
    configValue(git, root, `remote.${remote}.vcs`, signal),
  ])
  const value = url.stdout.replace(/\n$/u, '')
  const networkUrl = /^(?:https|ssh):\/\/[^/\s]+(?:\/[^\r\n]*)?$/u
  const scpUrl = /^(?:[^@:/\s]+@)?(?:\[[\da-f:.]+\]|[^@:/\s]+):[^:\r\n][^\r\n]*$/iu
  if (url.lossy || url.exitCode !== 0 || helper !== null
    || (!networkUrl.test(value) && (value.includes('://') || !scpUrl.test(value)))) {
    throw new VcsError('remote-failed', 'The remote does not support automatic fetch.')
  }
}

/** Retain configured branch selection, without allowing arbitrary destination refs. */
async function trackingRefspecs(git: GitRunner, root: string, remote: string, signal: AbortSignal): Promise<string[]> {
  const options = { cwd: root, signal }
  const configured = await git.run(['config', '--null', '--get-all', `remote.${remote}.fetch`], options)
  if (configured.lossy) throw outputTooLarge()
  const sources = 'refs/heads/'
  const destinations = `refs/remotes/${remote}/`
  const refspecs = configured.exitCode === 0 && configured.stdout.endsWith('\0')
    ? configured.stdout.slice(0, -1).split('\0') : []
  const invalid = () => new VcsError('fetch-refspec-unsupported', 'This remote is not configured to fetch only its own branch tracking refs.')
  if (refspecs.length > 32 || !refspecs.some(spec => !spec.startsWith('^'))) throw invalid()
  for (const spec of refspecs) {
    const negative = spec.startsWith('^')
    const [source, destination, ...extra] = spec.replace(/^[+^]/u, '').split(':')
    if (!source.startsWith(sources) || extra.length !== 0
      || (negative ? destination !== undefined : destination !== destinations + source.slice(sources.length))
      || (await git.run(['check-ref-format', '--refspec-pattern', source], options)).exitCode !== 0
      || (destination !== undefined && (await git.run(['check-ref-format', '--refspec-pattern', destination], options)).exitCode !== 0)) {
      throw invalid()
    }
  }
  return refspecs
}

/** Fetch only branch-tracking refs into this remote's own namespace. */
export async function fetchGitRemote(
  git: GitRunner, root: string, remote: string, mode: FetchMode, signal: AbortSignal,
): Promise<void> {
  const auto = mode === 'auto'
  if (auto) await requireBackgroundTransport(git, root, remote, signal)
  const refspecs = await trackingRefspecs(git, root, remote, signal)
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'fetch.bundleURI=']
  if (auto) args.push(
    '-c', 'core.alternateRefsCommand=:',
    '-c', 'credential.helper=',
    '-c', 'credential.interactive=false',
  )
  args.push(
    'fetch', '--quiet', '--atomic', '--no-prune', '--no-prune-tags', '--no-tags', '--no-recurse-submodules',
    '--no-auto-maintenance', '--no-write-commit-graph', '--refmap=',
  )
  // Do not run a checkout-supplied upload-pack command through the SSH server.
  if (auto) args.push('--upload-pack=git-upload-pack')
  // Preserve the local remote HEAD symref even if a remote advertises a branch named HEAD.
  args.push('--', remote, ...refspecs, '^refs/heads/HEAD')
  const result = await git.run(args, {
    cwd: root, signal,
    timeoutMs: REMOTE_TIMEOUT_MS,
    env: auto ? {
      // The protocol allowlist also covers URL rewrites and forced remote helpers.
      GIT_ALLOW_PROTOCOL: 'https:ssh',
      GIT_PROTOCOL_FROM_USER: '0',
      GIT_SSL_NO_VERIFY: '0',
      GIT_SSH_COMMAND: 'ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes -o PermitLocalCommand=no',
      GIT_SSH_VARIANT: 'ssh',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'never',
      GCM_INTERACTIVE: 'never',
    } : undefined,
  })
  if (result.exitCode !== 0) {
    throw new VcsError('remote-failed', 'The remote could not be fetched.', auto ? undefined : redactDetail(result.stderr))
  }
}
