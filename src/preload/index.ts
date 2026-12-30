import { contextBridge, ipcRenderer } from 'electron'
import { normalizeInvokeError } from './invoke-error'
import {
  AUTH_CHANNELS,
  DATA_SOURCE_CHANNELS,
  GOODS_CHANNELS,
  MIGRATION_CHANNELS,
  REMOTE_CHANNELS,
  SETTINGS_CHANNELS,
  TRANSFER_CHANNELS,
  UPDATE_CHANNELS
} from '../main/ipc/channels'
import type {
  AuthBridge,
  DataSourceBridge,
  GoodsBridge,
  GoodsTransferBridge,
  MigrationBridge,
  RemoteBridge,
  RuntimeBridge,
  SettingsBridge,
  UpdateBridge
} from './bridge-types'
import type { AuthState } from '@ims/contracts'
import type { AppSettings } from '@ims/contracts'
import type { DataSourceState, SwitchPrecheckReply, SwitchPrecheckRequest } from '@ims/contracts'
import type { RemoteConnectionState } from '@ims/contracts'
import type { MigrationState } from '@ims/contracts'
import type { UpdateState } from '@ims/contracts'

const invokeBridge: typeof ipcRenderer.invoke = (channel, ...args) =>
  Promise.resolve(ipcRenderer.invoke(channel, ...args)).catch((cause: unknown) => { throw normalizeInvokeError(cause) })

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

const authApi: AuthBridge = {
  getState: () => invokeBridge(AUTH_CHANNELS.getState),
  login: (input) => invokeBridge(AUTH_CHANNELS.login, input),
  logout: () => invokeBridge(AUTH_CHANNELS.logout),
  setCredentials: (input) => invokeBridge(AUTH_CHANNELS.setCredentials, input),
  disableLogin: (input) => invokeBridge(AUTH_CHANNELS.disableLogin, input),
  onStateChanged: (listener) => {
    const wrapped = (_event: unknown, state: AuthState) => listener(state)
    ipcRenderer.on(AUTH_CHANNELS.stateChanged, wrapped)
    return () => ipcRenderer.removeListener(AUTH_CHANNELS.stateChanged, wrapped)
  }
}

const goodsApi: GoodsBridge = {
  list: () => invokeBridge(GOODS_CHANNELS.list),
  listPage: (query) => invokeBridge(GOODS_CHANNELS.listPage, query),
  listCartonSizes: () => invokeBridge(GOODS_CHANNELS.listCartonSizes),
  create: (input) => invokeBridge(GOODS_CHANNELS.create, input),
  update: (id, input) => invokeBridge(GOODS_CHANNELS.update, id, input),
  updateStock: (id, stocks) => invokeBridge(GOODS_CHANNELS.updateStock, id, stocks),
  remove: (id) => invokeBridge(GOODS_CHANNELS.remove, id),
  removeMany: (ids) => invokeBridge(GOODS_CHANNELS.removeMany, ids),
  undo: () => invokeBridge(GOODS_CHANNELS.undo)
}

contextBridge.exposeInMainWorld('runtime', runtime)
contextBridge.exposeInMainWorld('authApi', authApi)
contextBridge.exposeInMainWorld('goodsApi', goodsApi)

const goodsTransferApi: GoodsTransferBridge = {
  prepareExport: (request) => invokeBridge(TRANSFER_CHANNELS.prepareExport, request),
  saveExport: (token, pdfOptions) => invokeBridge(TRANSFER_CHANNELS.saveExport, token, pdfOptions),
  importTemplate: () => invokeBridge(TRANSFER_CHANNELS.importTemplate),
  previewImport: () => invokeBridge(TRANSFER_CHANNELS.previewImport),
  confirmImport: (token) => invokeBridge(TRANSFER_CHANNELS.confirmImport, token)
}
contextBridge.exposeInMainWorld('goodsTransferApi', goodsTransferApi)

// 追加在现有 4 个 key 之后，保持 tests/goods.test.mjs 的 key 顺序断言只需在末尾加一项
const settingsApi: SettingsBridge = {
  get: () => invokeBridge(SETTINGS_CHANNELS.get),
  update: (patch) => invokeBridge(SETTINGS_CHANNELS.update, patch),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, settings: AppSettings) => listener(settings)
    ipcRenderer.on(SETTINGS_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(SETTINGS_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('settingsApi', settingsApi)

// 追加在现有 5 个 key 之后，保持 tests/goods.test.mjs 的 key 顺序断言只需在末尾加一项
const dataSourceApi: DataSourceBridge = {
  getState: () => invokeBridge(DATA_SOURCE_CHANNELS.getState),
  switch: (input) => invokeBridge(DATA_SOURCE_CHANNELS.switch, input),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: DataSourceState) => listener(state)
    ipcRenderer.on(DATA_SOURCE_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(DATA_SOURCE_CHANNELS.changed, wrapped)
  },
  acknowledgeUnknownOutcomes: () => invokeBridge(DATA_SOURCE_CHANNELS.acknowledgeUnknown),
  onSwitchPrecheck: (listener) => {
    const wrapped = (_event: unknown, request: SwitchPrecheckRequest) => listener(request)
    ipcRenderer.on(DATA_SOURCE_CHANNELS.precheck, wrapped)
    return () => ipcRenderer.removeListener(DATA_SOURCE_CHANNELS.precheck, wrapped)
  },
  replySwitchPrecheck: (reply: SwitchPrecheckReply) => invokeBridge(DATA_SOURCE_CHANNELS.precheckReply, reply)
}
contextBridge.exposeInMainWorld('dataSourceApi', dataSourceApi)

// 追加在现有 6 个 key 之后；远端 Token 只在主进程使用，不经此 Bridge 暴露。
const remoteApi: RemoteBridge = {
  getState: () => invokeBridge(REMOTE_CHANNELS.getState),
  configure: (input) => invokeBridge(REMOTE_CHANNELS.configure, input),
  check: () => invokeBridge(REMOTE_CHANNELS.check),
  login: (input) => invokeBridge(REMOTE_CHANNELS.login, input),
  logout: () => invokeBridge(REMOTE_CHANNELS.logout),
  updateCredentials: (input) => invokeBridge(REMOTE_CHANNELS.updateCredentials, input),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: RemoteConnectionState) => listener(state)
    ipcRenderer.on(REMOTE_CHANNELS.stateChanged, wrapped)
    return () => ipcRenderer.removeListener(REMOTE_CHANNELS.stateChanged, wrapped)
  }
}
contextBridge.exposeInMainWorld('remoteApi', remoteApi)

// 追加在末尾，保持既有 Bridge key 顺序不变；迁移指针与进度不含远端 Token
const migrationApi: MigrationBridge = {
  getState: () => invokeBridge(MIGRATION_CHANNELS.getState),
  precheck: () => invokeBridge(MIGRATION_CHANNELS.precheck),
  start: () => invokeBridge(MIGRATION_CHANNELS.start),
  cancel: () => invokeBridge(MIGRATION_CHANNELS.cancel),
  reconcile: () => invokeBridge(MIGRATION_CHANNELS.reconcile),
  abandonBatch: (batchId) => invokeBridge(MIGRATION_CHANNELS.abandonBatch, batchId),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: MigrationState) => listener(state)
    ipcRenderer.on(MIGRATION_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(MIGRATION_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('migrationApi', migrationApi)

// 追加在末尾，保持既有 Bridge key 顺序不变；更新检查只面向公开 Release
const updateApi: UpdateBridge = {
  getState: () => invokeBridge(UPDATE_CHANNELS.getState),
  check: () => invokeBridge(UPDATE_CHANNELS.check),
  download: () => invokeBridge(UPDATE_CHANNELS.download),
  install: () => invokeBridge(UPDATE_CHANNELS.install),
  openReleasePage: () => invokeBridge(UPDATE_CHANNELS.openReleasePage),
  onChanged: (listener) => {
    const wrapped = (_event: unknown, state: UpdateState) => listener(state)
    ipcRenderer.on(UPDATE_CHANNELS.changed, wrapped)
    return () => ipcRenderer.removeListener(UPDATE_CHANNELS.changed, wrapped)
  }
}
contextBridge.exposeInMainWorld('updateApi', updateApi)
