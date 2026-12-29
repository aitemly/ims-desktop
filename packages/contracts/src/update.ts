export const UPDATE_RELEASE_OWNER = 'aitemly'
export const UPDATE_RELEASE_REPO = 'ims-desktop'
export const UPDATE_RELEASES_PAGE_URL = `https://github.com/${UPDATE_RELEASE_OWNER}/${UPDATE_RELEASE_REPO}/releases`

export function releaseTagUrl(version: string): string {
  return `${UPDATE_RELEASES_PAGE_URL}/tag/v${version}`
}

export type UpdateStatus =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateProgress {
  /** 0-100 */
  readonly percent: number
  readonly bytesPerSecond: number
  readonly transferred: number
  readonly total: number
}

export interface UpdateState {
  readonly currentVersion: string
  readonly status: UpdateStatus
  readonly supported: boolean
  readonly unsupportedReason: string | null
  readonly availableVersion: string | null
  readonly releaseNotes: string | null
  readonly releaseUrl: string | null
  readonly progress: UpdateProgress | null
  readonly error: string | null
  readonly lastFailedAction: 'check' | 'download' | null
  readonly lastCheckTrigger: 'auto' | 'manual' | null
  readonly lastCheckedAt: string | null
}
