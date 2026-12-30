import { createHash } from 'node:crypto'
import type { LocalMigrationStagingPort, GoodsImportSession, ImportImageInspector, ImportImageInspection, SnapshotManifest } from '@ims/contracts'
import type { ImportResult } from '@ims/contracts'
import type { AdapterContext, GoodsBackend } from './router.ts'
import type { GoodsImportTransfer } from './router.ts'
import { DataSourceError } from './errors.ts'

interface LocalRequester {
  request<T>(op: string, payload?: unknown, options?: {
    signal?: AbortSignal
    context?: { generation: number; undoContextId: string }
  }): Promise<T>
}

function requestContext({ generation, undoContextId }: AdapterContext) {
  return { generation, undoContextId }
}

export function createRpcLocalGoodsBackend(client: LocalRequester): GoodsBackend {
  const callRead = <T>(op: string, payload: unknown, context: AdapterContext): Promise<T> =>
    client.request<T>(op, payload, { signal: context.signal, context: requestContext(context) })
  const callWrite = <T>(op: string, payload: unknown, context: AdapterContext): Promise<T> =>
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
  client: LocalRequester,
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
    async previewImport(bytes: Uint8Array): Promise<GoodsImportSession> {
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

        return await client.request<GoodsImportSession>('import.buildPreview', {
          scanId: scanned.scanId, inspections, pictureErrors
        })
      } finally {
        release()
      }
    },

    confirmImport: (previewHandle) => client.request<ImportResult>('import.confirm', { previewHandle })
  }
}

export function createRpcLocalMigrationPort(client: LocalRequester): LocalMigrationStagingPort {
  return {
    getMigrationStats: () => client.request('migration.stats'),
    getSourceInstanceId: () => client.request('migration.getSourceInstanceId'),
    loadMigrationPointer: () => client.request('migration.loadPointer'),
    saveMigrationPointer: (value) => client.request('migration.savePointer', { value }).then(() => undefined),
    captureMigrationSnapshot: (sourceInstanceId) =>
      client.request<{ snapshotId: string; manifest: SnapshotManifest }>('migration.captureSnapshot', { sourceInstanceId }),
    loadMigrationManifest: (snapshotId) => client.request('migration.loadManifest', { snapshotId }),
    hasMigrationSnapshotFiles: (manifest) => client.request('migration.hasFiles', { manifest }),
    readMigrationStagedFile: (request) => client.request('migration.readStagedFile', request),
    readMigrationProgress: (snapshotId) => client.request('migration.readProgress', { snapshotId }),
    writeMigrationProgress: (request) => client.request('migration.writeProgress', request).then(() => undefined),
    discardMigrationSnapshot: (snapshotId) => client.request('migration.discardSnapshot', { snapshotId }).then(() => undefined)
  }
}
