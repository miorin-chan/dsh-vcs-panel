import type { FetchAnswer, SyncAnswer } from '../api.js'
import type { RepoWriteResult } from '../useRepoActions.js'

export interface BatchSyncResult {
  succeeded: number
  failed: string[]
  skipped: number
  pushed: number
  pulled: number
}

async function runBatch<T>(
  repositories: readonly string[],
  total: number,
  execute: (repo: string) => Promise<RepoWriteResult<T>>,
  onSuccess: (value: T, result: BatchSyncResult) => void,
): Promise<BatchSyncResult> {
  const targets = new Set(repositories)
  const result: BatchSyncResult = { succeeded: 0, failed: [], skipped: total - targets.size, pushed: 0, pulled: 0 }
  for (const repo of targets) {
    const write = await execute(repo)
    if (!write.started) result.skipped++
    else if (!write.ok) result.failed.push(repo)
    else onSuccess(write.value, result)
  }
  return result
}

/** Sync repositories in order, keeping remote operations bounded and independent. */
export function runBatchSync(
  repositories: readonly string[],
  total: number,
  sync: (repo: string) => Promise<RepoWriteResult<SyncAnswer>>,
): Promise<BatchSyncResult> {
  return runBatch(repositories, total, sync, (value, result) => {
    result.succeeded++
    result.pushed += value.pushed
    result.pulled += value.pulled
  })
}

/** Fetch remotes sequentially for all eligible Git repositories in the overview. */
export function runBatchFetch(
  repositories: readonly string[],
  total: number,
  fetchRepo: (repo: string) => Promise<RepoWriteResult<FetchAnswer>>,
): Promise<BatchSyncResult> {
  return runBatch(repositories, total, fetchRepo, (value, result) => {
    if (value.outcome === 'fetched') result.succeeded++
    else result.skipped++
  })
}
