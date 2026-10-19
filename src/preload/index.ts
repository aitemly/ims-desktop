import { contextBridge } from 'electron'
import type { RuntimeBridge } from '../shared/runtime'

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

contextBridge.exposeInMainWorld('runtime', runtime)
