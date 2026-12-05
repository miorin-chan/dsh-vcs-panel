/**
 * Host half of `dsh-vcs-panel`.
 *
 * Authenticated routes under `/api/vcs.*` expose one repository's
 * working changes, a single file's hunks, its history, each turn's recorded
 * head and change totals, its local branches, and its remotes, plus an
 * overview of every discovered repository's pointers. Repository
 * management reads and writes discovery rules and Git/Jujutsu backend choices
 * owned by the session directory.
 * Version control write routes settle what the panel shows: `POST /api/vcs.sync` brings a Git branch
 * level with its upstream by fetching and then either fast-forwarding or
 * pushing, `POST /api/vcs.switch` checks out an existing local branch,
 * `POST /api/vcs.branch` runs one local or remote-branch action (rename,
 * delete, merge, rebase, push, checkout-remote, delete-remote, merge-remote,
 * pull-remote), `POST /api/vcs.tag` deletes or pushes a tag, and
 * `POST /api/vcs.commit-op` tags, branches, checks out, cherry-picks, reverts,
 * drops, merges, rebases, or resets at one commit. `POST /api/vcs.stash`
 * saves, applies, retrieves on a new branch, or drops a stash. `POST /api/vcs.stage`
 * stages or unstages a file or selected lines. `POST /api/vcs.stage-history`
 * undoes or redoes those index changes. Reset and drop
 * only follow an explicit dialog. Jujutsu bookmarks and tags are never
 * rewritten. The backend is chosen by the repository's configured preference
 * when its marker exists, else by marker precedence (Jujutsu before Git), and
 * runs through the injected subprocess service with fixed argv.
 */

import type { ConnectionFetchMethod } from '@deepseek-ai/dsh-client-connection'
import type { Context } from '@deepseek-ai/cordis'

import { createHandlers } from '../lib/handlers.js'
import type { VcsRouteHandlers } from '../lib/handlers.js'
import { createTurnTracker } from '../lib/turns.js'
import { createBackends } from '../lib/vcs/index.js'
import { createWatchHub } from '../lib/watch.js'

export { createHandlers } from '../lib/handlers.js'
export { createTurnTracker } from '../lib/turns.js'

/**
 * Services required: authenticated routes, session working directories,
 * backend execution, and filesystem containment.
 */
export const inject = ['connection', 'sessions', 'subprocess', 'fs']

/** The methods a route can own. */
type RouteMethod = Extract<ConnectionFetchMethod, 'GET' | 'POST'>

/** Map each registered HTTP method on one path to its handler key. */
type RouteHandlers = Readonly<Partial<Record<RouteMethod, keyof VcsRouteHandlers>>>

/**
 * Connection registers each exact path once, with all methods for that path.
 * A read follows the browser request and stops when the browser leaves; a
 * write runs to completion once started, bounded only by the plugin lifetime,
 * so a closed tab never cuts a push, fast-forward, or switch short.
 */
const ROUTES: readonly (readonly [string, RouteHandlers])[] = [
  ['/api/vcs.repositories', { GET: 'repositories' }],
  ['/api/vcs.repository-config', { GET: 'repositoryConfig', POST: 'saveRepositoryConfig' }],
  ['/api/vcs.repository-preview', { GET: 'repositoryPreview' }],
  ['/api/vcs.repository-scan', { GET: 'repositoryScan' }],
  ['/api/vcs.overview', { GET: 'overview' }],
  ['/api/vcs.activity', { GET: 'activity' }],
  ['/api/vcs.watch', { GET: 'watch' }],
  ['/api/vcs.status', { GET: 'status' }],
  ['/api/vcs.branches', { GET: 'branches' }],
  ['/api/vcs.remotes', { GET: 'remotes' }],
  ['/api/vcs.untracked', { GET: 'untracked' }],
  ['/api/vcs.diff', { GET: 'diff' }],
  ['/api/vcs.log', { GET: 'log' }],
  ['/api/vcs.commit', { GET: 'commit' }],
  ['/api/vcs.stash', { GET: 'stash', POST: 'stashOp' }],
  ['/api/vcs.stash-check', { GET: 'stashCheck' }],
  ['/api/vcs.turn', { GET: 'turn' }],
  ['/api/vcs.fetch', { POST: 'fetch' }],
  ['/api/vcs.sync', { POST: 'sync' }],
  ['/api/vcs.switch', { POST: 'switchBranch' }],
  ['/api/vcs.branch', { POST: 'branchOp' }],
  ['/api/vcs.tag', { POST: 'tagOp' }],
  ['/api/vcs.commit-op', { POST: 'commitOp' }],
  ['/api/vcs.worktree', { POST: 'worktreeOp' }],
  ['/api/vcs.stage', { POST: 'stage' }],
  ['/api/vcs.stage-history', { POST: 'stageHistory' }],
]

/** The normalized row config. */
export interface VcsPanelConfig {
  readonly enabled: boolean
}

/**
 * Normalize the row config. Only a literal `enabled: false` turns the feature
 * off; a missing or unreadable config leaves the routes registered.
 * @param raw - the config as Cordis supplied it.
 * @returns the normalized config.
 */
export function normalizeConfig(raw: unknown): VcsPanelConfig {
  const enabled = !(raw !== null && typeof raw === 'object' && 'enabled' in raw && raw.enabled === false)
  return { enabled }
}

/**
 * Register the routes and per-turn head observer inside Connection's
 * authentication fence.
 * @param ctx - Host context carrying every injected service.
 * @param config - the row config.
 * @returns nothing; the registrations live as long as the plugin.
 */
export function apply(ctx: Context, config: unknown): void {
  if (!normalizeConfig(config).enabled) return

  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'dsh-vcs-panel: lifetime')

  const backends = createBackends(ctx)
  const turnTracker = createTurnTracker(ctx, { backends, signal: lifetime.signal })
  ctx.effect(() => turnTracker.attach(), 'dsh-vcs-panel: turn heads')

  const watchHub = createWatchHub(ctx, { signal: lifetime.signal })
  ctx.effect(() => watchHub.attach(), 'dsh-vcs-panel: refresh signals')

  const handlers = createHandlers(ctx, { backends, turnTracker, watchHub, signal: lifetime.signal })

  for (const [path, byMethod] of ROUTES) {
    ctx.effect(
      () => ctx.connection.fetch.register({
        path,
        methods: Object.keys(byMethod) as RouteMethod[],
        requestBody: 'buffered',
        fetch: async (request: Request): Promise<Response> => {
          const key = byMethod[request.method as RouteMethod]
          if (key === undefined) throw new Error(`dsh-vcs-panel: no handler for ${request.method}`)
          // Watch owns the original request for its stream lifetime; fetch cancels
          // preflight on tab leave while keeping an admitted flight shared.
          if (key === 'watch' || key === 'fetch') return handlers[key](request)
          return handlers[key](new Request(request, {
            signal: request.method === 'GET'
              ? AbortSignal.any([request.signal, lifetime.signal])
              : lifetime.signal,
          }))
        },
      }),
      `dsh-vcs-panel: ${path}`,
    )
  }
}
