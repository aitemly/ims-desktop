import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Goods, GoodsInput, GoodsPage, ImportResult } from '@ims/contracts'
import { runMigrations } from './migrations/index.ts'
import { LocalImageStore } from './image-store.ts'
import { createGoodsEngine } from './goods.ts'
import type { GoodsDataAccess } from './types.ts'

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
 * - 构造函数不触碰文件系统；initialize() 打开/迁移业务库、迁移旧图片目录并清理图片回收区。
 * - initialize() 幂等（ready 状态重复调用不重建连接、不清撤销）；close() 幂等（关闭连接并清空实例内撤销栈）；
 *   close() 后再次 initialize() 会从磁盘重新打开。
 * - 历史认证表/设置表仅作为迁移兼容留存，实例绝不作为应用锁的权威来源。
 */
export class LocalService {
  readonly dataDir: string
  readonly databasePath: string
  readonly images: LocalImageStore

  private _db: DatabaseSync | null = null
  private _schemaVersion = 0
  private _status: LocalServiceStatus = 'new'
  private readonly engine: ReturnType<typeof createGoodsEngine>

  constructor(options: LocalServiceOptions) {
    if (!options || typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new Error('createLocalService requires a non-empty dataDir')
    }
    this.dataDir = resolve(options.dataDir)
    this.databasePath = resolve(this.dataDir, options.databaseFileName ?? 'ims-local.db')
    this.images = new LocalImageStore({
      imagesDir: resolve(this.dataDir, 'goods-images'),
      legacyImagesDir: resolve(this.dataDir, 'product-images'),
      trashDir: resolve(this.dataDir, 'goods-images-trash')
    })
    this.engine = createGoodsEngine({
      getDatabase: () => this.requireDatabase(),
      images: this.images
    })
  }

  get status(): LocalServiceStatus {
    return this._status
  }

  get isOpen(): boolean {
    return this._db !== null && this._status === 'ready'
  }

  get isReady(): boolean {
    return this.isOpen
  }

  initialize(): LocalDatabaseInfo {
    if (this._status === 'ready' && this._db) {
      return { filePath: this.databasePath, schemaVersion: this._schemaVersion }
    }

    mkdirSync(dirname(this.databasePath), { recursive: true })
    const database = new DatabaseSync(this.databasePath)
    try {
      database.exec('PRAGMA foreign_keys = ON')
      database.exec('PRAGMA journal_mode = WAL')
      const schemaVersion = runMigrations(database)
      const openedAt = new Date().toISOString()
      database
        .prepare(`
          INSERT INTO app_metadata (key, value) VALUES ('last_opened_at', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `)
        .run(openedAt)
      const stored = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('last_opened_at') as { value: string } | undefined
      if (stored?.value !== openedAt) throw new Error('SQLite read-back verification failed')

      // 仅在本地服务启动时执行：旧图片目录改名迁移与上次会话遗留回收区清理
      this.images.migrateLegacyDirectory()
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

  requireDatabase(): DatabaseSync {
    this.ready()
    return this._db!
  }

  get database(): DatabaseSync {
    return this.requireDatabase()
  }

  get goods(): GoodsDataAccess {
    return this.engine.access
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
    return this.engine.importGoodsBatch(values, expectedBaseline)
  }

  close(): void {
    const current = this._db
    this._db = null
    this._status = 'closed'
    this.engine.clearUndo()
    if (current) {
      try { current.close() } catch { /* 已关闭 */ }
    }
  }
}

export function createLocalService(options: LocalServiceOptions): LocalService {
  return new LocalService(options)
}
