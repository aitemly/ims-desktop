import { contextBridge, ipcRenderer } from 'electron'
import { AUTH_CHANNELS, type AuthBridge, type AuthState } from '../shared/auth'
import { GOODS_CHANNELS, type GoodsBridge } from '../shared/goods'
import type { RuntimeBridge } from '../shared/runtime'
import { TRANSFER_CHANNELS, type GoodsTransferBridge } from '../shared/goods-transfer'
import { SETTINGS_CHANNELS, type AppSettings, type SettingsBridge } from '../shared/settings'
import {
  DATA_SOURCE_CHANNELS, type DataSourceBridge, type DataSourceState,
  type SwitchPrecheckReply, type SwitchPrecheckRequest
} from '../shared/data-source'
import { REMOTE_CHANNELS, type RemoteBridge, type RemoteConnectionState } from '../shared/remote'
import { MIGRATION_CHANNELS, type MigrationBridge, type MigrationState } from '../shared/migration'
import { UPDATE_CHANNELS, type UpdateBridge, type UpdateState } from '../shared/update'

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

const authApi: AuthBridge = {
  getState: () => ipcRenderer.invoke(AUTH_CHANNELS.getState),
  login: (input) => ipcRenderer.invoke(AUTH_CHANNELS.login, input),
  logout: () => ipcRenderer.invoke(AUTH_CHANNELS.logout),
  setCredentials: (input) => ipcRenderer.invoke(AUTH_CHANNELS.setCredentials, input),
  disableLogin: (input) => ipcRenderer.invoke(AUTH_CHANNELS.disableLogin, input),
  onStateChanged: (listener) => {
    const wrapped = (_event: unknown, state: AuthState) => listener(state)
    ipcRenderer.on(AUTH_CHANNELS.stateChanged, wrapped)
    return () => ipcRenderer.removeListener(AUTH_CHANNELS.stateChanged, wrapped)
  }
}

const goodsApi: GoodsBridge = {
  list: () => ipcRenderer.invoke(GOODS_CHANNELS.list),
  listPage: (query) => ipcRenderer.invoke(GOODS_CHANNELS.listPage, query),
  listCartonSizes: () => ipcRenderer.invoke(GOODS_CHANNELS.listCartonSizes),
  create: (input) => ipcRenderer.invoke(GOODS_CHANNELS.create, input),
  update: (id, input) => ipcRenderer.invoke(GOODS_CHANNELS.update, id, input),
  updateStock: (id, stocks) => ipcRenderer.invoke(GOODS_CHANNELS.updateStock, id, stocks),
  remove: (id) => ipcRenderer.invoke(GOODS_CHANNELS.remove, id),
  removeMany: (ids) => ipcRenderer.invoke(GOODS_CHANNELS.removeMany, ids),
  undo: () => ipcRenderer.invoke(GOODS_CHANNELS.undo)
}

contextBridge.exposeInMainWorld('runtime', runtime)
contextBridge.exposeInMainWorld('authApi', authApi)
contextBridge.exposeInMainWorld('goodsApi', goodsApi)

const goodsTransferApi: GoodsTransferBridge = {
  prepareExport: (request) => ipcRenderer.invoke(TRANSFER_CHANNELS.prepareExport, request),
  saveExport: (token, pdfOptions) => ipcRenderer.invoke(TRANSFER_CHANNELS.saveExport, token, pdfOptions),
  importTemplate: () => ipcRenderer.invoke(TRANSFER_CHANNELS.importTemplate),
  previewImport: () => ipcRenderer.invoke(TRANSFER_CHANNELS.previewImport),
  confirmImport: (token) => ipcRenderer.invoke(TRANSFER_CHANNELS.confirmImport, token)
}
contextBridge.exposeInMainWorld('goodsTransferApi', goodsTransferApi)

// 追加在现有 4 个 key 之后，保持 tests/goods.test.mjs 的 key 顺序断言只需在末尾加一项
const settingsApi: SettingsBridge = {
  get: () => ipcRenderer.invoke(SETTINGS_CHANNELS.get),
  update: (patch) => ipcRenderer.invoke(SETTINGS_CHANNELS.update, patch),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, settings: AppSettings) => listener(settings)
    ipcRenderer.on(SETTINGS_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(SETTINGS_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('settingsApi', settingsApi)

// 追加在现有 5 个 key 之后，保持 tests/goods.test.mjs 的 key 顺序断言只需在末尾加一项
const dataSourceApi: DataSourceBridge = {
  getState: () => ipcRenderer.invoke(DATA_SOURCE_CHANNELS.getState),
  switch: (input) => ipcRenderer.invoke(DATA_SOURCE_CHANNELS.switch, input),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: DataSourceState) => listener(state)
    ipcRenderer.on(DATA_SOURCE_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(DATA_SOURCE_CHANNELS.changed, wrapped)
  },
  acknowledgeUnknownOutcomes: () => ipcRenderer.invoke(DATA_SOURCE_CHANNELS.acknowledgeUnknown),
  onSwitchPrecheck: (listener) => {
    const wrapped = (_event: unknown, request: SwitchPrecheckRequest) => listener(request)
    ipcRenderer.on(DATA_SOURCE_CHANNELS.precheck, wrapped)
    return () => ipcRenderer.removeListener(DATA_SOURCE_CHANNELS.precheck, wrapped)
  },
  replySwitchPrecheck: (reply: SwitchPrecheckReply) => ipcRenderer.invoke(DATA_SOURCE_CHANNELS.precheckReply, reply)
}
contextBridge.exposeInMainWorld('dataSourceApi', dataSourceApi)

// 追加在现有 6 个 key 之后；远端 Token 只在主进程使用，不经此 Bridge 暴露。
const remoteApi: RemoteBridge = {
  getState: () => ipcRenderer.invoke(REMOTE_CHANNELS.getState),
  configure: (input) => ipcRenderer.invoke(REMOTE_CHANNELS.configure, input),
  check: () => ipcRenderer.invoke(REMOTE_CHANNELS.check),
  login: (input) => ipcRenderer.invoke(REMOTE_CHANNELS.login, input),
  logout: () => ipcRenderer.invoke(REMOTE_CHANNELS.logout),
  updateCredentials: (input) => ipcRenderer.invoke(REMOTE_CHANNELS.updateCredentials, input),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: RemoteConnectionState) => listener(state)
    ipcRenderer.on(REMOTE_CHANNELS.stateChanged, wrapped)
    return () => ipcRenderer.removeListener(REMOTE_CHANNELS.stateChanged, wrapped)
  }
}
contextBridge.exposeInMainWorld('remoteApi', remoteApi)

// 追加在末尾，保持既有 Bridge key 顺序不变；迁移指针与进度不含远端 Token
const migrationApi: MigrationBridge = {
  getState: () => ipcRenderer.invoke(MIGRATION_CHANNELS.getState),
  precheck: () => ipcRenderer.invoke(MIGRATION_CHANNELS.precheck),
  start: () => ipcRenderer.invoke(MIGRATION_CHANNELS.start),
  cancel: () => ipcRenderer.invoke(MIGRATION_CHANNELS.cancel),
  reconcile: () => ipcRenderer.invoke(MIGRATION_CHANNELS.reconcile),
  abandonBatch: (batchId) => ipcRenderer.invoke(MIGRATION_CHANNELS.abandonBatch, batchId),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: MigrationState) => listener(state)
    ipcRenderer.on(MIGRATION_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(MIGRATION_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('migrationApi', migrationApi)

// 追加在末尾，保持既有 Bridge key 顺序不变；更新检查只面向公开 Release
const updateApi: UpdateBridge = {
  getState: () => ipcRenderer.invoke(UPDATE_CHANNELS.getState),
  check: () => ipcRenderer.invoke(UPDATE_CHANNELS.check),
  download: () => ipcRenderer.invoke(UPDATE_CHANNELS.download),
  install: () => ipcRenderer.invoke(UPDATE_CHANNELS.install),
  openReleasePage: () => ipcRenderer.invoke(UPDATE_CHANNELS.openReleasePage),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: UpdateState) => listener(state)
    ipcRenderer.on(UPDATE_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(UPDATE_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('updateApi', updateApi)
