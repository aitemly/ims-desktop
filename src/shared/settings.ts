// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { SETTINGS_CHANNELS } from '../main/ipc/channels'
export type { AuthSettings, UpdateSettings, AppSettings, WritableSettings, SettingsPatch, SettingsMutation } from '@ims/contracts'
export type { SettingsBridge } from '../preload/bridge-types'
