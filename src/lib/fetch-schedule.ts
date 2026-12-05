import type { FetchMode } from './fetch.js'

const SUCCESS_TTL_MS = 3 * 60_000
const BACKOFF_MS = [5, 15, 30].map(minutes => minutes * 60_000)
const AUTO_LIMIT = 2

export interface FetchAnswer {
  outcome: 'fetched' | 'skipped'
  remote?: string
  remotes?: string[]
  nextEligibleAt?: number
}

export interface FetchTarget {
  /** Verified, canonical common Git directory, shared across worktrees. */
  store: string
  remote: string
  /** The same aliases used by the repository-wide write lock. */
  keys: readonly string[]
}

interface FetchFlight {
  mode: FetchMode
  target: FetchTarget
  done: Promise<FetchAnswer>
}

interface Freshness {
  failures: number
  nextEligibleAt: number
}

/** Coordinate panel writes and fetches for one Host lifetime. No auto work is queued. */
export function createFetchSchedule(now = Date.now) {
  const freshness = new Map<string, Freshness>()
  const flights = new Set<FetchFlight>()
  const writes = new Set<string>()
  const identity = ({ store, remote }: Pick<FetchTarget, 'store' | 'remote'>) => JSON.stringify([store, remote])
  const matching = (keys: readonly string[]) => [...flights].filter(flight => keys.some(key => flight.target.keys.includes(key)))
  const writing = (keys: readonly string[]) => keys.some(key => writes.has(key))

  function markFetched(target: Pick<FetchTarget, 'store' | 'remote'>): number {
    const nextEligibleAt = now() + SUCCESS_TTL_MS
    freshness.set(identity(target), { failures: 0, nextEligibleAt })
    return nextEligibleAt
  }

  function beginWrite(keys: readonly string[]) {
    if (writing(keys)) return undefined
    // Reserve synchronously so the next auto request cannot overtake the writer.
    for (const key of keys) writes.add(key)
    return {
      ready: Promise.allSettled(matching(keys).map(flight => flight.done)),
      release: () => { for (const key of keys) writes.delete(key) },
    }
  }

  async function fetch(
    target: FetchTarget, mode: FetchMode, run: () => Promise<void>, busy: () => never,
  ): Promise<FetchAnswer> {
    const { keys, remote } = target
    const id = identity(target)
    const conflicting = matching(keys)
    const state = freshness.get(id)
    if (mode === 'auto') {
      if (state !== undefined && state.nextEligibleAt > now()) {
        return { outcome: 'skipped', remote, nextEligibleAt: state.nextEligibleAt }
      }
      if (writing(keys) || conflicting.length > 0 || [...flights].filter(flight => flight.mode === 'auto').length >= AUTO_LIMIT) {
        return { outcome: 'skipped', remote }
      }
    } else {
      const shared = conflicting.find(flight => identity(flight.target) === id)
      if (shared !== undefined) {
        const result = await shared.done
        if (result.outcome === 'fetched') return result
        // A failed noninteractive attempt does not restrict a user's retry.
        return fetch(target, mode, run, busy)
      }
      if (writing(keys)) busy()
    }

    const done = (async (): Promise<FetchAnswer> => {
      // Yield once to publish the flight, including explicit fetches waiting on another remote.
      await Promise.allSettled(conflicting.map(flight => flight.done))
      try {
        await run()
        return { outcome: 'fetched', remote, nextEligibleAt: markFetched(target) }
      } catch (error) {
        if (mode === 'manual') throw error
        const failures = Math.min((state?.failures ?? 0) + 1, BACKOFF_MS.length)
        const nextEligibleAt = now() + BACKOFF_MS[failures - 1]
        freshness.set(id, { failures, nextEligibleAt })
        return { outcome: 'skipped', remote, nextEligibleAt }
      }
    })()
    const flight = { mode, target, done }
    flights.add(flight)
    try {
      return await done
    } finally {
      flights.delete(flight)
    }
  }

  return { beginWrite, fetch, markFetched }
}
