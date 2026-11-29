import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Api, RepositoryInfo } from './api.js'
import { intersectsFetchViewport, openingFetchTargets, startAutoFetchPoll } from './auto-fetch.js'

export type FetchLayout = 'overview' | 'tiled'

function documentForeground(): boolean {
  return document.visibilityState === 'visible' && typeof document.hasFocus === 'function' && document.hasFocus()
    && globalThis.navigator?.onLine !== false
}

function* visibleRepositories(root: HTMLElement, layout: FetchLayout): Iterable<string> {
  const scrollport = root.querySelector(layout === 'overview' ? '.vcs-overview-list' : '.vcs-tile-columns')
  if (scrollport === null) return
  const clip = scrollport.getBoundingClientRect()
  for (const row of scrollport.querySelectorAll<HTMLElement>('[data-repository]')) {
    const path = row.dataset.repository
    if (path !== undefined && intersectsFetchViewport(row.getBoundingClientRect(), clip, window.innerWidth, window.innerHeight)) yield path
  }
}

interface AutoFetchOptions {
  api: Api
  visible: boolean
  current: string | null
  currentBusy: boolean
  /** Null while the session's repository catalog is not available. */
  repositories: readonly RepositoryInfo[] | null
  layout: FetchLayout | null
  layoutReady: boolean
  rootRef: RefObject<HTMLElement | null>
  isRepoWriting: (repo: string) => boolean
  onFetched: (repo: string) => void
  /** Give this layout's initial motion time to place rows inside its scrollport. */
  openingDelay: number
}

/** The only recurring timer targets the current Git repo. An overview opening gets one bounded sample. */
export function useAutoFetch(options: AutoFetchOptions): () => void {
  const { api, current, currentBusy, layout, layoutReady, openingDelay, repositories, visible } = options
  const latest = useRef(options)
  latest.current = options
  const [foreground, setForeground] = useState(() => typeof document !== 'undefined' && documentForeground())
  const [reconnect, setReconnect] = useState(0)
  const onReconnect = useCallback(() => { setReconnect(value => value + 1) }, [])
  const running = useRef(new Map<string, { api: Api; result: Promise<number | undefined> }>())
  const sampled = useRef<{ api: Api; layout: FetchLayout } | null>(null)

  useEffect(() => {
    const update = () => { setForeground(documentForeground()) }
    update()
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  const run = useCallback(async (api: Api, repo: string): Promise<number | undefined> => {
    const now = latest.current
    if (now.api !== api || !now.visible || !documentForeground() || now.isRepoWriting(repo)) return
    const previous = running.current.get(repo)
    if (previous?.api === api) return previous.result
    const result = api.fetch(repo, { mode: 'auto' }).then(answer => {
      if (answer.outcome === 'fetched' && latest.current.api === api) latest.current.onFetched(repo)
      return answer.nextEligibleAt
    }).catch(() => {
      // Background network and Host failures leave the last good UI in place.
      return undefined
    })
    running.current.set(repo, { api, result })
    try {
      return await result
    } finally {
      if (running.current.get(repo)?.result === result) running.current.delete(repo)
    }
  }, [])

  useEffect(() => {
    if (!visible || !foreground || current === null || currentBusy) return undefined
    return startAutoFetchPoll(async () => latest.current.current === current ? run(api, current) : undefined)
  }, [api, current, currentBusy, foreground, reconnect, run, visible])

  const catalogReady = repositories !== null
  useEffect(() => {
    if (!visible || sampled.current?.api !== api || sampled.current.layout !== layout) sampled.current = null
    if (!visible || layout === null) return undefined
    if (!foreground || !catalogReady || !layoutReady || (sampled.current?.api === api && sampled.current.layout === layout)) return undefined
    let stopped = false
    const timer = setTimeout(async () => {
      const now = latest.current
      const root = now.rootRef.current
      if (root === null || now.api !== api || now.layout !== layout || !now.visible || !documentForeground()) return
      sampled.current = { api, layout }
      const git = new Set(now.repositories?.filter(repo => repo.vcs === 'git').map(repo => repo.path))
      const targets = openingFetchTargets(now.current, visibleRepositories(root, layout), repo => git.has(repo) && !now.isRepoWriting(repo))
      // The current repo's poll starts independently and first. Don't occupy the
      // Host's other automatic slots while that request is still running.
      const first = now.current === null ? undefined : running.current.get(now.current)
      if (first?.api === api) await first.result
      for (const repo of targets) {
        const current = latest.current
        if (stopped || current.layout !== layout || !current.visible || !documentForeground()) break
        if (current.current !== repo && current.repositories?.some(entry => entry.path === repo && entry.vcs === 'git')) await run(api, repo)
      }
    }, openingDelay)
    return () => { stopped = true; clearTimeout(timer) }
  }, [api, catalogReady, foreground, layout, layoutReady, openingDelay, run, visible])

  return onReconnect
}
