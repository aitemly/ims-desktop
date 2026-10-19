import { contextBridge, ipcRenderer } from 'electron'
import { PRODUCT_CHANNELS, type ProductBridge } from '../shared/products'
import type { RuntimeBridge } from '../shared/runtime'

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

const productApi: ProductBridge = {
  list: () => ipcRenderer.invoke(PRODUCT_CHANNELS.list),
  create: (input) => ipcRenderer.invoke(PRODUCT_CHANNELS.create, input),
  update: (id, input) => ipcRenderer.invoke(PRODUCT_CHANNELS.update, id, input),
  remove: (id) => ipcRenderer.invoke(PRODUCT_CHANNELS.remove, id)
}

contextBridge.exposeInMainWorld('runtime', runtime)
contextBridge.exposeInMainWorld('productApi', productApi)
