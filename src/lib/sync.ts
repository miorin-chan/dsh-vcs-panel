/**
 * Git branch sync: the write behind the Sync button and its context menu.
 *
 * Sync brings the checked-out branch level with its configured upstream
 * without creating, merging, or rewriting commits: it fetches the upstream
 * remote, then either fast-forwards the branch or pushes it. Context-menu modes
 * run one step cleanly: `pull` only fast-forwards, `pull-rebase` fast-forwards
 * or rebases local commits onto upstream (aborting on conflict), and `push`
 * pushes the checked-out branch (or publishes an unpublished branch when one
 * target remote is clear).
 *
 * Every argv is fixed strings plus values read back from git itself (branch
 * name, remote, merge ref), each checked before it reaches a later command.
 */

import type { GitRunner } from './git.js'
import type { SyncAnswer } from './vcs/index.js'
import { REMOTE_TIMEOUT_MS } from './command.js'
import { badRequest, VcsError } from './errors.js'
import { configValue, listUsableRemotes, readBranchUpstream, redactDetail, runPorcelainPush } from './git-utils.js'
import { commitAt, rebaseCurrentOntoRevision, validateRefFormat } from './ref-utils.js'

export type SyncMode = 'sync' | 'pull' | 'pull-rebase' | 'push'

/** One branch's tracking pair, from git's own config. */
interface BranchTracking {
  branch: string
  remote: string
  merge: string
}

/** The upstream name and the commit counts on each side of it. */
interface BranchDivergence {
  upstream: string
  ahead: number
  behind: number
}

/**
 * The checked-out branch name when HEAD points at a branch with at least one commit.
 * @param git - command runner.
 * @param root - repository root.
 * @param signal - cancellation.
 * @param unbornMessage - error message when the checked-out branch has no commits yet.
 * @returns the checked-out branch name.
 */
async function checkedOutCommitBranch(
  git: GitRunner,
  root: string,
  signal: AbortSignal,
  unbornMessage: string,
): Promise<string> {
  const [symbolic, verified] = await Promise.all([
    git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, signal }),
    git.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: root, signal }),
  ])
  const branch = symbolic.exitCode === 0 ? symbolic.stdout.trim() : ''
  if (branch === '') throw new VcsError('no-upstream', 'Sync needs a checked-out branch.')
  if (verified.exitCode !== 0) throw badRequest(unbornMessage)
  return branch
}

/**
 * The checked-out branch and the upstream it tracks, from git's own config.
 * @param git - command runner.
 * @param root - repository root.
 * @param signal - cancellation.
 * @returns the tracking pair.
 * @throws `no-upstream` for a detached HEAD or an untracked branch.
 */
async function trackingBranch(git: GitRunner, root: string, signal: AbortSignal): Promise<BranchTracking> {
  const branch = await checkedOutCommitBranch(git, root, signal, 'The branch has no commits to sync.')
  const { remote, merge } = await readBranchUpstream(git, root, branch, signal, {
    allowLocal: true,
    missingMessage: 'This branch has no upstream to sync with.',
    invalidMessage: 'This branch has an upstream sync cannot use.',
  })
  return { branch, remote, merge }
}

/**
 * Fetch the branch's upstream remote and notify the fetch freshness schedule
 * when the standard wildcard refspec refreshed all tracking branches.
 */
async function fetchUpstreamRemote(
  git: GitRunner,
  root: string,
  remote: string,
  signal: AbortSignal,
  onFetch?: (remote: string) => void,
): Promise<void> {
  // A branch tracking another local branch (`remote = .`) has nothing to fetch.
  if (remote === '.') return
  const fetched = await git.run(['fetch', '--quiet', remote], {
    cwd: root,
    signal,
    timeoutMs: REMOTE_TIMEOUT_MS,
  })
  if (fetched.exitCode !== 0) {
    throw new VcsError(
      'remote-failed',
      'The remote could not be fetched.',
      redactDetail(fetched.stderr),
    )
  }
  if (onFetch !== undefined) {
    // A single-branch or custom fetch cannot stand in for a full remote refresh.
    const refspec = await git.run(['config', '--get-all', `remote.${remote}.fetch`], { cwd: root, signal }).catch(() => undefined)
    const full = `refs/heads/*:refs/remotes/${remote}/*\n`
    if (refspec?.exitCode === 0 && !refspec.lossy
      && (refspec.stdout === full || refspec.stdout === `+${full}`)) {
      onFetch(remote)
    }
  }
}

/**
 * Commits on each side of `HEAD...@{upstream}`.
 * @param git - command runner.
 * @param root - repository root.
 * @param signal - cancellation.
 * @returns the upstream name and counts.
 */
async function divergence(git: GitRunner, root: string, signal: AbortSignal): Promise<BranchDivergence> {
  const [named, counted] = await Promise.all([
    git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { cwd: root, signal }),
    git.run(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], { cwd: root, signal }),
  ])
  if (named.exitCode !== 0) {
    throw new VcsError('no-upstream', 'The upstream branch is not available on the remote.')
  }
  const upstream = named.stdout.trim()
  const match = counted.exitCode === 0 ? /^(\d+)\s+(\d+)\s*$/u.exec(counted.stdout) : null
  if (match === null) throw new VcsError('internal', 'The branch could not be compared with its upstream.')
  return { upstream, ahead: Number(match[1]), behind: Number(match[2]) }
}

/** Fast-forward the checked-out branch to `@{upstream}`, throwing `pull-blocked` on refusal. */
async function fastForwardUpstream(git: GitRunner, root: string, signal: AbortSignal): Promise<void> {
  const merged = await git.run(['merge', '--ff-only', '--quiet', '@{upstream}'], {
    cwd: root,
    signal,
  })
  if (merged.exitCode !== 0) {
    throw new VcsError(
      'pull-blocked',
      'The branch could not be fast-forwarded.',
      redactDetail(merged.stderr),
    )
  }
}

/** Resolve which configured remote an unpublished branch push targets. */
async function resolvePublishRemote(git: GitRunner, root: string, signal: AbortSignal): Promise<string> {
  const usable = await listUsableRemotes(git, root, signal)
  if (usable.length === 0) {
    throw new VcsError('no-remote', 'This repository has no configured remote to push to.')
  }
  if (usable.length === 1) return usable[0]
  const [pushDefault, defaultRemote] = await Promise.all([
    configValue(git, root, 'remote.pushDefault', signal),
    configValue(git, root, 'checkout.defaultRemote', signal),
  ])
  if (pushDefault !== null && usable.includes(pushDefault)) return pushDefault
  if (defaultRemote !== null && usable.includes(defaultRemote)) return defaultRemote
  throw new VcsError('multiple-remotes', 'This repository has multiple remotes and no default push remote.')
}

/** Count commits reachable from `revArgs` via `git rev-list --count`, defaulting to 0. */
async function countCommits(git: GitRunner, root: string, revArgs: readonly string[], signal: AbortSignal): Promise<number> {
  const result = await git.run(['rev-list', '--count', ...revArgs], { cwd: root, signal })
  if (result.exitCode !== 0) return 0
  const count = Number(result.stdout.trim())
  return Number.isSafeInteger(count) && count >= 0 ? count : 0
}

/** Push the checked-out branch to its configured upstream, or publish it when it has none. */
async function pushCheckedOutBranch(git: GitRunner, root: string, signal: AbortSignal): Promise<SyncAnswer> {
  const branch = await checkedOutCommitBranch(git, root, signal, 'The branch has no commits to push.')
  const [configuredRemote, configuredMerge] = await Promise.all([
    configValue(git, root, `branch.${branch}.remote`, signal),
    configValue(git, root, `branch.${branch}.merge`, signal),
  ])

  if (configuredRemote !== null && configuredMerge !== null) {
    const { remote, merge } = await readBranchUpstream(git, root, branch, signal, {
      allowLocal: false,
      missingMessage: 'This branch has no remote upstream to push to.',
      invalidMessage: 'This branch has an upstream push cannot use.',
    })
    const upstreamExists = await commitAt(git, root, '@{upstream}', signal) !== null
    const aheadCount = upstreamExists
      ? await countCommits(git, root, ['@{upstream}..HEAD'], signal)
      : await countCommits(git, root, ['HEAD', '--not', `--remotes=${remote}`], signal)
    const { pushed } = await runPorcelainPush(git, root, {
      remote,
      args: [`refs/heads/${branch}:${merge}`],
    }, signal)
    return {
      upstream: `${remote}/${merge.slice('refs/heads/'.length)}`,
      pulled: 0,
      pushed: pushed ? (aheadCount > 0 ? aheadCount : 1) : 0,
    }
  }

  if (configuredRemote !== null || configuredMerge !== null) {
    throw new VcsError('no-upstream', 'This branch has an upstream push cannot use.')
  }

  await validateRefFormat(
    git,
    root,
    `refs/heads/${branch}`,
    'branch-invalid',
    'That branch name is not a valid branch name.',
    signal,
  )
  const targetRemote = await resolvePublishRemote(git, root, signal)
  const newCommits = await countCommits(git, root, ['HEAD', '--not', `--remotes=${targetRemote}`], signal)
  const { pushed } = await runPorcelainPush(git, root, {
    remote: targetRemote,
    setUpstream: true,
    args: [`refs/heads/${branch}:refs/heads/${branch}`],
  }, signal)
  return {
    upstream: `${targetRemote}/${branch}`,
    pulled: 0,
    pushed: pushed ? newCommits : 0,
    published: true,
  }
}

/**
 * Sync, pull, pull-rebase, or push the checked-out branch with its upstream.
 *
 * @param git - command runner.
 * @param root - repository root.
 * @param signal - cancellation; the Host lifetime, not the browser request.
 * @param onFetch - freshness callback after a full wildcard remote fetch.
 * @param mode - sync operation mode (`'sync'` by default).
 * @returns what moved.
 */
export async function syncGitBranch(
  git: GitRunner,
  root: string,
  signal: AbortSignal,
  onFetch?: (remote: string) => void,
  mode: SyncMode = 'sync',
): Promise<SyncAnswer> {
  if (mode === 'push') return pushCheckedOutBranch(git, root, signal)
  if (mode === 'pull-rebase' && await commitAt(git, root, 'REBASE_HEAD', signal) !== null) {
    throw new VcsError('rebase-blocked', 'A rebase is already in progress in this repository.')
  }

  const { branch, remote, merge } = await trackingBranch(git, root, signal)
  await fetchUpstreamRemote(git, root, remote, signal, onFetch)

  const { upstream, ahead, behind } = await divergence(git, root, signal)

  if (mode === 'pull') {
    if (behind === 0) return { upstream, pulled: 0, pushed: 0 }
    if (ahead > 0) throw new VcsError('diverged', 'The branch and its upstream have diverged.')
    await fastForwardUpstream(git, root, signal)
    return { upstream, pulled: behind, pushed: 0 }
  }

  if (mode === 'pull-rebase') {
    if (behind === 0) return { upstream, pulled: 0, pushed: 0 }
    if (ahead === 0) {
      await fastForwardUpstream(git, root, signal)
      return { upstream, pulled: behind, pushed: 0 }
    }
    await rebaseCurrentOntoRevision(git, root, { targetArg: '@{upstream}' }, signal)
    return { upstream, pulled: behind, pushed: 0, rebased: true }
  }

  if (ahead > 0 && behind > 0) {
    throw new VcsError('diverged', 'The branch and its upstream have diverged.')
  }
  if (behind > 0) {
    await fastForwardUpstream(git, root, signal)
    return { upstream, pulled: behind, pushed: 0 }
  }
  if (ahead > 0) {
    await runPorcelainPush(git, root, {
      remote,
      args: [`refs/heads/${branch}:${merge}`],
    }, signal)
    return { upstream, pulled: 0, pushed: ahead }
  }
  return { upstream, pulled: 0, pushed: 0 }
}
