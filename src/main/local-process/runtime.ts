import type { LocalMigrationStagingPort, ImportImageInspector, GoodsDataAccess } from '@ims/contracts'
import type { GoodsImportTransfer } from '@ims/adapter/router'
import { createRpcLocalGoodsBackend, createRpcLocalImportTransfer, createRpcLocalMigrationPort } from '@ims/adapter/local'
import { LocalServiceProcessClient } from './rpc-client'

export interface LocalServiceRpcRuntime {
  readonly client: LocalServiceProcessClient
  readonly goods: GoodsDataAccess
  readonly transfer: GoodsImportTransfer
  readonly migration: LocalMigrationStagingPort
  readonly statusChannel: string
  readonly importTemplate: () => Promise<Buffer>
  start(): Promise<void>
  onStatusChange(listener: (status: import('./rpc-client').LocalServiceProcessStatus, prev: import('./rpc-client').LocalServiceProcessStatus | null) => void): void
  loadLocalImageByUrl(url: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
  readLocalImageByFileName(fileName: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
}

export const LOCAL_SERVICE_PROCESS_STATUS_CHANNEL = 'local-service:process-status'

export interface CreateLocalServiceRpcRuntimeOptions extends Omit<import('./rpc-client').LocalServiceProcessClientOptions, 'transportFactory'> {
  readonly entryPath?: string
  readonly transportFactory?: import('./rpc-client').LocalProcessTransportFactory
  readonly inspectorFactory: () => ImportImageInspector
  readonly defaultEntryPath: string
  readonly createElectronTransport: (entryPath: string, testHooks: boolean) => import('./rpc-client').LocalProcessTransportFactory
}

export function createLocalServiceRpcRuntime(options: CreateLocalServiceRpcRuntimeOptions): LocalServiceRpcRuntime {
  const { defaultEntryPath, entryPath, createElectronTransport, inspectorFactory, transportFactory, ...clientOptions } = options
  const client = new LocalServiceProcessClient({
    ...clientOptions,
    transportFactory: transportFactory ?? createElectronTransport(entryPath ?? defaultEntryPath, options.enableTestHooks ?? false)
  })
  const migration = createRpcLocalMigrationPort(client)
  const readLocalImageByFileName = async (fileName: string) => {
    try { return await client.request<{ bytes: Uint8Array; contentType: string } | null>('image.read', { fileName }) }
    catch { return null }
  }
  return {
    client,
    goods: createRpcLocalGoodsBackend(client),
    transfer: createRpcLocalImportTransfer(client, { inspectorFactory }),
    migration,
    statusChannel: LOCAL_SERVICE_PROCESS_STATUS_CHANNEL,
    async importTemplate() {
      const bytes = await client.request<Uint8Array>('import.template')
      return Buffer.from(bytes)
    },
    async start() {
      try {
        await client.start()
      } catch (error) {
        console.warn('[local-service] initial child start failed:', error instanceof Error ? error.message : error)
      }
    },
    onStatusChange(listener) {
      let prev: import('./rpc-client').LocalServiceProcessStatus | null = null
      client.onStatusChange((status) => {
        const current = prev
        prev = status
        listener(status, current)
      })
    },
    async loadLocalImageByUrl(url) {
      if (typeof url !== 'string' || !url.startsWith('ims-image://local/')) return null
      return readLocalImageByFileName(url.slice('ims-image://local/'.length))
    },
    readLocalImageByFileName
  }
}
