// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { UPDATE_RELEASE_OWNER, UPDATE_RELEASE_REPO, UPDATE_RELEASES_PAGE_URL, releaseTagUrl } from '@ims/contracts'
export type { UpdateStatus, UpdateProgress, UpdateState } from '@ims/contracts'
export { UPDATE_CHANNELS } from '../main/ipc/channels'
export type { UpdateBridge } from '../preload/bridge-types'
