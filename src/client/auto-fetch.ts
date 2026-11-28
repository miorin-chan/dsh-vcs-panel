export const AUTO_FETCH_INTERVAL_MS = 3 * 60 * 1000
const OPENING_FETCH_LIMIT = 3

/** Choose up to three visible Git repositories besides the current one. */
export function openingFetchTargets(
  current: string | null, visible: Iterable<string>, eligible: (repo: string) => boolean,
): string[] {
  const targets = new Set<string>()
  for (const repo of visible) {
    if (targets.size >= OPENING_FETCH_LIMIT) break
    if (repo !== current && eligible(repo)) targets.add(repo)
  }
  return [...targets]
}

/** Schedule the next attempt after the Host's TTL, or one interval after settlement. */
export function startAutoFetchPoll(attempt: () => Promise<number | undefined>): () => void {
  let stopped = false
  let timer = setTimeout(tick, 0)
  async function tick() {
    const nextEligibleAt = await attempt()
    if (stopped) return
    const remaining = typeof nextEligibleAt === 'number' ? nextEligibleAt - Date.now() : NaN
    // Bound clock skew and prevent rapid retries if the Host's deadline already passed.
    const delay = Number.isFinite(remaining)
      ? Math.max(1_000, Math.min(remaining, 30 * 60 * 1000)) : AUTO_FETCH_INTERVAL_MS
    timer = setTimeout(tick, delay)
  }
  return () => { stopped = true; clearTimeout(timer) }
}

/** Test for a positive area inside both the scrollport and the browser viewport. */
export function intersectsFetchViewport(
  row: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  scrollport: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  return Math.min(row.right, scrollport.right, viewportWidth) > Math.max(row.left, scrollport.left, 0)
    && Math.min(row.bottom, scrollport.bottom, viewportHeight) > Math.max(row.top, scrollport.top, 0)
}
