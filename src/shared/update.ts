import type { ApiResult } from './api'

export const UPDATE_CHANNELS = {
  getState: 'update:get-state',
  check: 'update:check',
  download: 'update:download',
  install: 'update:install',
  openReleasePage: 'update:open-release-page',
  changed: 'update:changed'
} as const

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
  /** false 表示当前环境不支持自动更新（如未打包开发运行） */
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

export interface UpdateBridge {
  getState(): Promise<ApiResult<UpdateState>>
  check(): Promise<ApiResult<UpdateState>>
  download(): Promise<ApiResult<UpdateState>>
  install(): Promise<ApiResult<null>>
  openReleasePage(): Promise<ApiResult<null>>
  onChanged(listener: (state: UpdateState) => void): () => void
}
