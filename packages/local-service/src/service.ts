import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  GOODS_IMAGE_MAX_BYTES,
  LOCAL_SOURCE_INSTANCE_METADATA_KEY,
  MIGRATION_POINTER_METADATA_KEY,
  type Goods,
  type GoodsImportSession,
  type GoodsPage,
  type ImportResult
} from '@ims/contracts'
import { listGoods as listGoodsQuery } from './goods.ts'
import {
  buildLocalMigrationSnapshotSync,
  readSnapshotManifestSync,
  readSnapshotProgressSync,
  readVerifiedStagedFile,
  writeSnapshotProgressSync,
  type SnapshotManifest
} from './migration/snapshot.ts'
import type { LocalMigrationStagingPort } from '@ims/contracts'
import {
  parseImportWithInspector,
  type GoodsImportParseResult,
  type ImportImageInspector
} from './import-excel.ts'
import { initializeCatalog } from './database.ts'
import { LocalImageStore } from './image-store.ts'
import { createGoodsEngine } from './goods.ts'
import type { DataAccessContext, GoodsDataAccess } from '@ims/contracts'

export type LocalServiceStatus = 'new' | 'ready' | 'closed'

export interface LocalDatabaseInfo {
  readonly filePath: string
  readonly schemaVersion: number
}

export interface LocalServiceOptions {
  /** 本地服务数据目录（业务库 ims-local.db、goods-images 等均在目录内）；由调用方注入，绝不读取 Electron app 路径 */
  readonly dataDir: string
  readonly databaseFileName?: string
}

/**
 * 独立 Node.js 本地服务实例：
 * - 实例拥有数据库连接、文件根目录、撤销状态与资源生命周期；实例之间互不影响。
 * - 构造函数不触碰文件系统；initialize() 打开/迁移业务库、清理图片回收区。
 * - initialize() 幂等（ready 状态重复调用不重建连接、不清撤销）；close() 幂等（关闭连接并清空实例内撤销栈）；
 *   close() 后再次 initialize() 会从磁盘重新打开。
 */
export class LocalService {
  readonly dataDir: string
  readonly databasePath: string
  readonly images: LocalImageStore

  private _db: DatabaseSync | null = null
  private _schemaVersion = 0
  private _status: LocalServiceStatus = 'new'
  private readonly engine: ReturnType<typeof createGoodsEngine>
  private readonly stagingRootDir: string
  private readonly previews = new Map<string, Pick<GoodsImportParseResult, 'inputs' | 'baseline'> & { expiresAt: number }>()
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(options: LocalServiceOptions) {
    if (!options || typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new Error('createLocalService requires a non-empty dataDir')
    }
    this.dataDir = resolve(options.dataDir)
    this.databasePath = resolve(this.dataDir, options.databaseFileName ?? 'ims-local.db')
    this.images = new LocalImageStore({
      imagesDir: resolve(this.dataDir, 'goods-images'),
      trashDir: resolve(this.dataDir, 'goods-images-trash')
    })
    this.stagingRootDir = resolve(this.dataDir, 'migration-staging')
    this.engine = createGoodsEngine({
      getDatabase: () => this.requireDatabase(),
      images: this.images
    })
    this.migration = this.createMigrationPort()
    const engine = this.engine
    let undoContextId: string | undefined
    const write = <T>(ctx: DataAccessContext, operation: () => Promise<T>) =>
      this.runExclusive(() => {
        if (ctx.undoContextId !== undoContextId) {
          engine.clearUndo()
          undoContextId = ctx.undoContextId
        }
        return operation()
      })
    this.goodsDataAccess = {
      list: (ctx) => engine.access.list(ctx),
      listPage: (ctx, query) => engine.access.listPage(ctx, query),
      listCartonSizes: (ctx) => engine.access.listCartonSizes(ctx),
      create: (ctx, input) => write(ctx, () => engine.access.create(ctx, input)),
      update: (ctx, id, input) => write(ctx, () => engine.access.update(ctx, id, input)),
      updateStock: (ctx, id, stock) => write(ctx, () => engine.access.updateStock(ctx, id, stock)),
      remove: (ctx, id) => write(ctx, () => engine.access.remove(ctx, id)),
      removeMany: (ctx, ids) => write(ctx, () => engine.access.removeMany(ctx, ids)),
      undo: (ctx) => write(ctx, () => engine.access.undo(ctx))
    }
  }

  readonly migration: LocalMigrationStagingPort
  private readonly goodsDataAccess: GoodsDataAccess

  private runExclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  get status(): LocalServiceStatus {
    return this._status
  }

  get isOpen(): boolean {
    return this._db !== null && this._status === 'ready'
  }

  initialize(): LocalDatabaseInfo {
    if (this._status === 'ready' && this._db) {
      return { filePath: this.databasePath, schemaVersion: this._schemaVersion }
    }

    mkdirSync(dirname(this.databasePath), { recursive: true })
    const database = new DatabaseSync(this.databasePath)
    try {
      database.exec('PRAGMA foreign_keys = ON')
      const schemaVersion = initializeCatalog(database)
      database.exec('PRAGMA journal_mode = WAL')
      this.images.emptyTrash()

      this._db = database
      this._schemaVersion = schemaVersion
      this._status = 'ready'
      return { filePath: this.databasePath, schemaVersion }
    } catch (error) {
      try { database.close() } catch { /* ignore */ }
      throw error
    }
  }

  ready(): this {
    if (!this.isOpen || !this._db) {
      throw new Error('Local service is not ready; call initialize() before accessing local business data')
    }
    return this
  }

  private requireDatabase(): DatabaseSync {
    this.ready()
    return this._db!
  }

  get database(): DatabaseSync {
    return this.requireDatabase()
  }

  get goods(): GoodsDataAccess {
    return this.goodsDataAccess
  }

  listGoods(): Goods[] {
    this.requireDatabase()
    return this.engine.listGoods()
  }

  listGoodsPage(query: unknown): GoodsPage {
    this.requireDatabase()
    return this.engine.listGoodsPage(query)
  }

  previewGoodsBatch(values: unknown[]) {
    this.requireDatabase()
    return this.engine.previewGoodsBatch(values)
  }

  importGoodsBatch(values: unknown[], expectedBaseline?: string): Promise<ImportResult> {
    this.requireDatabase()
    return this.runExclusive(() => this.engine.importGoodsBatch(values, expectedBaseline))
  }

  /** 本地图片受限读取：只返回字节与 MIME（不返回路径、不创建或改名目录），超出白名单或大小上限返回 null */
  async readImageData(request: { readonly fileName: string }): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const fileName = request?.fileName
    if (typeof fileName !== 'string' || !this.images.isValidFileName(fileName)) return null
    const loaded = await this.images.read(fileName)
    if (!loaded || loaded.bytes.byteLength === 0 || loaded.bytes.byteLength > GOODS_IMAGE_MAX_BYTES) return null
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(loaded.contentType)) return null
    return { bytes: new Uint8Array(loaded.bytes), contentType: loaded.contentType }
  }

  /** 供导出使用的本地图片读取（按完整 ims-image://local/ URL 读取受限字节数据） */
  async readImageByUrlData(request: { readonly imageUrl: string }): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (typeof request?.imageUrl !== 'string' || !request.imageUrl.startsWith('ims-image://local/')) return null
    const fileName = this.images.fileNameFromUrl(request.imageUrl)
    return this.readImageData({ fileName })
  }

  /**
   * 本地 Excel 导入预览：显式注入图片检查器（可缺省；含图且缺省时显式抛 IMPORT_IMAGE_DECODER_UNAVAILABLE）。
   * 使用本实例业务目录作为基线快照，纯数据参数、无外部句柄或路径。
   */
  async previewImportExcel(
    buffer: Uint8Array,
    options?: { readonly inspectorFactory?: () => ImportImageInspector }
  ): Promise<GoodsImportParseResult> {
    this.initialize()
    const current = listGoodsQuery(this.requireDatabase())
    return parseImportWithInspector(buffer, options?.inspectorFactory, current, (change, url) => this.images.unchanged(change, url))
  }

  // 预览内容与基线成对留在本地服务，宿主只保管一次性句柄。
  storeImportPreview({ inputs, baseline, preview }: GoodsImportParseResult): GoodsImportSession {
    const previewHandle = randomUUID()
    if (!preview.issues.length) {
      const now = Date.now()
      for (const [key, entry] of this.previews) {
        if (entry.expiresAt <= now || this.previews.size >= 4) this.previews.delete(key)
      }
      this.previews.set(previewHandle, { inputs, baseline, expiresAt: now + 15 * 60_000 })
    }
    return { previewHandle, preview }
  }

  get previewCount(): number {
    return this.previews.size
  }

  async confirmImport(previewHandle: string): Promise<ImportResult> {
    const entry = this.previews.get(previewHandle)
    this.previews.delete(previewHandle)
    if (!entry || entry.expiresAt <= Date.now()) {
      throw Object.assign(new Error('导入预览已过期或已使用，请重新预览'), { code: 'IMPORT_PREVIEW_EXPIRED' })
    }
    return this.importGoodsBatch(entry.inputs, entry.baseline)
  }

  createImportTransfer(options?: { readonly inspectorFactory?: () => ImportImageInspector }) {
    return {
      previewImport: async (bytes: Uint8Array) => this.storeImportPreview(await this.previewImportExcel(bytes, options)),
      confirmImport: (previewHandle: string) => this.confirmImport(previewHandle)
    }
  }

  private isValidSnapshotId(id: unknown): id is string {
    return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  }

  private stagingDirForId(snapshotId: string): string | null {
    if (!this.isValidSnapshotId(snapshotId)) return null
    const target = resolve(this.stagingRootDir, snapshotId)
    return target.startsWith(`${this.stagingRootDir}${sep}`) ? target : null
  }

  private createMigrationPort(): LocalMigrationStagingPort {
    return {
      getMigrationStats: async () => {
        this.initialize()
        const goods = listGoodsQuery(this.requireDatabase())
        const imageUrls = new Set<string>()
        for (const item of goods) {
          if (item.imageUrl) imageUrls.add(item.imageUrl)
          for (const color of item.colors) if (color.imageUrl) imageUrls.add(color.imageUrl)
        }
        return {
          goodsCount: goods.length,
          colorCount: goods.reduce((sum, item) => sum + item.colors.length, 0),
          imageCount: imageUrls.size
        }
      },
      getSourceInstanceId: async () => {
        this.initialize()
        const database = this.requireDatabase()
        const key = LOCAL_SOURCE_INSTANCE_METADATA_KEY
        const row = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key) as { value: string } | undefined
        if (row?.value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.value)) return row.value
        const id = randomUUID()
        database.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, id)
        return id
      },
      loadMigrationPointer: async () => {
        this.initialize()
        const row = this.requireDatabase().prepare('SELECT value FROM app_metadata WHERE key = ?').get(MIGRATION_POINTER_METADATA_KEY) as { value: string } | undefined
        return row?.value ?? null
      },
      saveMigrationPointer: async (value) => {
        this.initialize()
        const database = this.requireDatabase()
        if (value === null) {
          database.prepare('DELETE FROM app_metadata WHERE key = ?').run(MIGRATION_POINTER_METADATA_KEY)
        } else {
          database.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(MIGRATION_POINTER_METADATA_KEY, value)
        }
      },
      captureMigrationSnapshot: async (sourceInstanceId) => {
        this.initialize()
        return this.runExclusive(async () => {
          const snapshotId = randomUUID()
          const stagingDir = this.stagingDirForId(snapshotId)!
          try {
            // 单同步片段内读取完整业务目录快照，随后在实例写互斥保护下捕获图片字节并写暂存
            const goodsSnapshot = listGoodsQuery(this.requireDatabase())
            const built = buildLocalMigrationSnapshotSync({
              goods: goodsSnapshot,
              sourceInstanceId,
              stagingDir,
              snapshotId,
              readImageSync: (imageUrl) => {
                try { return this.images.readSync(this.images.fileNameFromUrl(imageUrl)) } catch { return null }
              }
            })
            return { snapshotId: built.manifest.snapshotId, manifest: built.manifest }
          } catch (error) {
            this.discardMigrationSnapshotInternal(snapshotId)
            throw error
          }
        })
      },
      loadMigrationManifest: async (snapshotId) => {
        const dir = this.stagingDirForId(snapshotId)
        if (!dir || !existsSync(dir)) return null
        const manifest = readSnapshotManifestSync(dir)
        return manifest && manifest.snapshotId === snapshotId ? manifest : null
      },
      hasMigrationSnapshotFiles: async (manifest: SnapshotManifest) => {
        if (!manifest || !this.isValidSnapshotId(manifest.snapshotId)) return false
        const dir = this.stagingDirForId(manifest.snapshotId)
        if (!dir || !existsSync(dir)) return false
        const safeName = (name: unknown) => typeof name === 'string' && name.length > 0 && basename(name) === name && !name.includes('..')
        return manifest.chunks.every((c) => safeName(c.fileName) && existsSync(join(dir, c.fileName))) &&
          manifest.images.every((i) => safeName(i.fileName) && existsSync(join(dir, i.fileName)))
      },
      readMigrationStagedFile: async (request) => {
        const dir = this.stagingDirForId(request?.snapshotId)
        if (!dir) throw new Error('快照标识无效')
        const bytes = readVerifiedStagedFile(dir, request.fileName, request.sha256, request.sizeBytes)
        return new Uint8Array(bytes)
      },
      readMigrationProgress: async (snapshotId) => {
        const dir = this.stagingDirForId(snapshotId)
        return dir ? [...readSnapshotProgressSync(dir)] : []
      },
      writeMigrationProgress: async (request) => {
        const dir = this.stagingDirForId(request?.snapshotId)
        if (!dir) throw new Error('快照标识无效')
        writeSnapshotProgressSync(dir, new Set(request.uploadedImageIds.filter((id) => typeof id === 'string')))
      },
      discardMigrationSnapshot: async (snapshotId) => {
        this.discardMigrationSnapshotInternal(snapshotId)
      }
    }
  }

  private discardMigrationSnapshotInternal(snapshotId: string): void {
    const target = this.stagingDirForId(snapshotId)
    if (!target) return
    try {
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    } catch { /* 清理失败不影响业务库 */ }
  }

  close(): void {
    const current = this._db
    this._db = null
    this._status = 'closed'
    this.previews.clear()
    this.engine.clearUndo()
    if (current) {
      try { current.close() } catch { /* 已关闭 */ }
    }
  }
}

export function createLocalService(options: LocalServiceOptions): LocalService {
  return new LocalService(options)
}
