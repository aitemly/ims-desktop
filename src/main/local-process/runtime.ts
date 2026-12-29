import { createHash } from 'node:crypto'
import type { GoodsInput } from '@ims/contracts'
import type { LocalMigrationStagingPort, GoodsImportParseResult, ImportImageInspector, ImportImageInspection, SnapshotManifest } from '@ims/contracts'
import type { ImportResult } from '@ims/contracts'
import type { DataAccessContext, GoodsDataAccess } from '../data-access/types'
import type { GoodsImportTransfer } from '../data-source/manager'
import { DataSourceError } from '../data-source/errors'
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

export interface CreateLocalServiceRpcRuntimeOptions {
  readonly dataDir: string
  readonly entryPath?: string
  readonly transportFactory?: import('./rpc-client').LocalProcessTransportFactory
  readonly timeoutsMs?: CreateLocalServiceRpcRuntimePartialTimeouts
  readonly startTimeoutMs?: number
  readonly shutdownTimeoutMs?: number
  readonly shutdownKillWaitMs?: number
  readonly enableTestHooks?: boolean
  readonly autoRestart?: boolean
  readonly maxAutoRestartsInWindow?: number
  readonly inspectorFactory?: () => ImportImageInspector
  readonly defaultEntryPath?: string
}

type CreateLocalServiceRpcRuntimePartialTimeouts = import('./rpc-client').LocalServiceProcessClientOptions['timeoutsMs']

function requestContext(context: DataAccessContext): { generation?: number; undoContextId?: string } {
  return { generation: context.generation, ...(context.undoContextId ? { undoContextId: context.undoContextId } : {}) }
}

export function createRpcLocalGoodsBackend(client: LocalServiceProcessClient): GoodsDataAccess {
  const callRead = <T>(op: string, payload: unknown, context: DataAccessContext): Promise<T> =>
    client.request<T>(op, payload, { signal: context.signal, context: requestContext(context) })
  const callWrite = <T>(op: string, payload: unknown, context: DataAccessContext): Promise<T> =>
    client.request<T>(op, payload, { context: requestContext(context) })

  return {
    list: (context) => callRead('goods.list', {}, context),
    listPage: (context, query) => callRead('goods.listPage', { query }, context),
    listCartonSizes: (context) => callRead('goods.listCartonSizes', {}, context),
    create: (context, input) => callWrite('goods.create', { input }, context),
    update: (context, id, input) => callWrite('goods.update', { id, input }, context),
    updateStock: (context, id, stocks) => callWrite('goods.updateStock', { id, stocks }, context),
    remove: (context, id) => callWrite('goods.remove', { id }, context),
    removeMany: (context, ids) => callWrite('goods.removeMany', { ids }, context),
    undo: (context) => callWrite('goods.undo', {}, context)
  }
}

export function createRpcLocalImportTransfer(
  client: LocalServiceProcessClient,
  options: { inspectorFactory: () => ImportImageInspector; maxConcurrentPreviews?: number }
): GoodsImportTransfer {
  const maxConcurrent = options.maxConcurrentPreviews ?? 2
  let active = 0
  const waiters: Array<() => void> = []

  const acquire = (): Promise<void> => {
    if (active < maxConcurrent) { active += 1; return Promise.resolve() }
    return new Promise<void>((resolve) => waiters.push(() => { active += 1; resolve() }))
  }
  const release = () => {
    active -= 1
    const next = waiters.shift()
    if (next) next()
  }

  return {
    async previewImport(bytes: Uint8Array): Promise<GoodsImportParseResult> {
      if (bytes.byteLength > 20 * 1024 * 1024) throw new DataSourceError('IMPORT_FILE_TOO_LARGE', 'Excel 文件不能超过 20 MB')
      await acquire()
      try {
        const scanned = await client.request<{
          scanId: string
          pictures: Array<{ key: string; extension: string; data: Uint8Array }>
        }>('import.scan', { bytes: new Uint8Array(bytes) })

        const inspections: Record<string, ImportImageInspection> = {}
        const pictureErrors: Record<string, string> = {}
        if (scanned.pictures.length > 0) {
          let inspector: ImportImageInspector
          try {
            inspector = options.inspectorFactory()
          } catch {
            throw new DataSourceError('IMPORT_IMAGE_DECODER_UNAVAILABLE', '当前环境不具备图片解码检查能力，无法预览带图导入')
          }
          const cache = new Map<string, { ok: true; value: ImportImageInspection } | { ok: false; message: string }>()
          try {
            for (const picture of scanned.pictures) {
              const digest = createHash('sha256').update(picture.data).digest('hex') + ':' + picture.extension
              let cached = cache.get(digest)
              if (!cached) {
                try {
                  cached = { ok: true, value: await inspector.inspect(picture.data, picture.extension) }
                } catch (error) {
                  cached = { ok: false, message: error instanceof Error ? error.message : '图片无效，请重新插入图片' }
                }
                cache.set(digest, cached)
              }
              if (cached.ok) inspections[picture.key] = cached.value
              else pictureErrors[picture.key] = cached.message
            }
          } finally {
            inspector.close()
          }
        }

        const built = await client.request<{ previewHandle: string; baseline: string; preview: GoodsImportParseResult['preview'] }>(
          'import.buildPreview',
          { scanId: scanned.scanId, inspections, pictureErrors }
        )
        return { inputs: [], baseline: built.baseline, preview: built.preview, previewHandle: built.previewHandle }
      } finally {
        release()
      }
    },

    async confirmImport(inputs: readonly GoodsInput[], baseline: string, previewHandle?: string): Promise<ImportResult> {
      if (previewHandle) return client.request<ImportResult>('import.confirm', { previewHandle, baseline })
      return client.request<ImportResult>('import.importBatch', { values: [...inputs], baseline })
    }
  }
}

export function createRpcLocalMigrationPort(client: LocalServiceProcessClient): LocalMigrationStagingPort {
  return {
    getMigrationStats: () => client.request('migration.stats'),
    getSourceInstanceId: () => client.request('migration.getSourceInstanceId'),
    loadMigrationPointer: () => client.request('migration.loadPointer'),
    saveMigrationPointer: (value) => client.request('migration.savePointer', { value }).then(() => undefined),
    captureMigrationSnapshot: (sourceInstanceId) =>
      client.request<{ snapshotId: string; manifest: SnapshotManifest }>('migration.captureSnapshot', { sourceInstanceId }),
    loadMigrationManifest: (snapshotId) => client.request('migration.loadManifest', { snapshotId }),
    hasMigrationSnapshotFiles: (manifest) => client.request('migration.hasFiles', { manifest }),
    readMigrationStagedFile: async (request) => {
      const res = await client.request<Uint8Array>('migration.readStagedFile', request)
      return res instanceof Uint8Array ? new Uint8Array(res) : new Uint8Array(res as unknown as ArrayBuffer)
    },
    readMigrationProgress: (snapshotId) => client.request('migration.readProgress', { snapshotId }),
    writeMigrationProgress: (request) => client.request('migration.writeProgress', request).then(() => undefined),
    discardMigrationSnapshot: (snapshotId) => client.request('migration.discardSnapshot', { snapshotId }).then(() => undefined)
  }
}

/** 组合本地 RPC 客户端与各受限适配器（纯运行时组装，主进程与 Electron 传输细节由宿主 bootstrap 注入） */
export function createLocalServiceRpcRuntime(options: CreateLocalServiceRpcRuntimeOptions & {
  readonly defaultEntryPath: string
  readonly createElectronTransport: (entryPath: string, testHooks: boolean) => import('./rpc-client').LocalProcessTransportFactory
}): LocalServiceRpcRuntime {
  const testHooks = options.enableTestHooks ?? false
  const transportFactory = options.transportFactory ?? options.createElectronTransport(options.entryPath ?? options.defaultEntryPath, testHooks)
  const client = new LocalServiceProcessClient({
    dataDir: options.dataDir,
    transportFactory,
    ...(options.timeoutsMs ? { timeoutsMs: options.timeoutsMs } : {}),
    ...(options.startTimeoutMs !== undefined ? { startTimeoutMs: options.startTimeoutMs } : {}),
    ...(options.shutdownTimeoutMs !== undefined ? { shutdownTimeoutMs: options.shutdownTimeoutMs } : {}),
    ...(options.shutdownKillWaitMs !== undefined ? { shutdownKillWaitMs: options.shutdownKillWaitMs } : {}),
    enableTestHooks: testHooks,
    ...(options.autoRestart !== undefined ? { autoRestart: options.autoRestart } : {}),
    ...(options.maxAutoRestartsInWindow !== undefined ? { maxAutoRestartsInWindow: options.maxAutoRestartsInWindow } : {})
  })
  const migration = createRpcLocalMigrationPort(client)
  const readLocalImageByFileName = async (fileName: string) => {
    try { return await client.request<{ bytes: Uint8Array; contentType: string } | null>('image.read', { fileName }) }
    catch { return null }
  }
  return {
    client,
    goods: createRpcLocalGoodsBackend(client),
    transfer: createRpcLocalImportTransfer(client, { inspectorFactory: options.inspectorFactory!, maxConcurrentPreviews: 2 }),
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
