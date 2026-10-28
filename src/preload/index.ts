import { contextBridge, ipcRenderer } from 'electron'
import { AUTH_CHANNELS, type AuthBridge, type AuthSession } from '../shared/auth'
import { GOODS_CHANNELS, type GoodsBridge } from '../shared/goods'
import type { RuntimeBridge } from '../shared/runtime'
import { TRANSFER_CHANNELS, type GoodsTransferBridge } from '../shared/goods-transfer'

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

const authApi: AuthBridge = {
  getSession: () => ipcRenderer.invoke(AUTH_CHANNELS.getSession),
  login: (input) => ipcRenderer.invoke(AUTH_CHANNELS.login, input),
  changePassword: (input) => ipcRenderer.invoke(AUTH_CHANNELS.changePassword, input),
  logout: () => ipcRenderer.invoke(AUTH_CHANNELS.logout),
  onSessionChanged: (listener) => {
    const wrapped = (_event: unknown, session: AuthSession) => listener(session)
    ipcRenderer.on(AUTH_CHANNELS.sessionChanged, wrapped)
    return () => ipcRenderer.removeListener(AUTH_CHANNELS.sessionChanged, wrapped)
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
