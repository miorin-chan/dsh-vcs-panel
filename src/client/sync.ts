/**
 * Sync and remote-transfer descriptors shared by every Sync button and its
 * context menu (header, overview rows, All repositories row, and tiled columns).
 */

/** Operation modes accepted by `POST /api/vcs.sync`. */
export type SyncMode = 'sync' | 'pull' | 'pull-rebase' | 'push'

/** Actions offered inside the Sync button's context menu. */
export type SyncMenuAction = 'fetch' | 'pull' | 'pull-rebase' | 'push'

/** Any batch write started from the "All repositories" sync control. */
export type BatchSyncAction = 'sync' | SyncMenuAction

/** Visual group, destructiveness, and localized menu labels for one sync menu action. */
export interface SyncActionMeta {
  /** Menu group; actions in the same group stay together without a separator. */
  readonly group: number
  /** Whether the action is styled as destructive. */
  readonly destructive: boolean
  /** Locale key for a single repository's sync menu. */
  readonly labelKey: string
  /** Locale key for the "All repositories" sync menu. */
  readonly allLabelKey: string
}

/** Display order of actions in every Sync context menu. */
export const SYNC_MENU_ACTIONS: readonly SyncMenuAction[] = Object.freeze([
  'fetch',
  'pull',
  'pull-rebase',
  'push',
])

/** Metadata per Sync menu action. */
export const SYNC_ACTION_META: Readonly<Record<SyncMenuAction, SyncActionMeta>> = Object.freeze({
  fetch: { group: 0, destructive: false, labelKey: 'sync.menuFetch', allLabelKey: 'all.menuFetch' },
  pull: { group: 1, destructive: false, labelKey: 'sync.menuPull', allLabelKey: 'all.menuPull' },
  'pull-rebase': { group: 1, destructive: false, labelKey: 'sync.menuPullRebase', allLabelKey: 'all.menuPullRebase' },
  push: { group: 2, destructive: false, labelKey: 'sync.menuPush', allLabelKey: 'all.menuPush' },
})

/** Busy tooltip / progress keys for sync and remote-transfer writes. */
export const SYNC_BUSY_KEYS: Readonly<Record<string, string>> = Object.freeze({
  sync: 'top.syncing',
  fetch: 'fetch.working',
  pull: 'sync.pulling',
  'pull-rebase': 'sync.rebasing',
  push: 'sync.pushing',
})

/** Look up descriptor metadata for one Sync context-menu action id. */
export function syncActionMeta(action: string): SyncActionMeta | undefined {
  return SYNC_ACTION_META[action as SyncMenuAction]
}
