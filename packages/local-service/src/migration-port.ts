import type { SnapshotManifest } from './migration/snapshot.ts'

/**
 * 本地服务对外提供的首次迁移受限数据接口。
 * 进程边界安全：参数与返回值均为可结构化克隆的数据（字符串/数字/JSON/字节数组），
 * 不传递函数、数据库句柄、窗口对象或外部文件路径。内部暂存目录由本地服务自行持有。
 */
export interface LocalMigrationStagingPort {
  /** 本地目录统计（货品数、颜色数、去重前的引用图片文件计数口径与原预检查一致） */
  getMigrationStats(): { goodsCount: number; colorCount: number; imageCount: number }
  /** 本地来源实例 ID（存储在业务库 app_metadata） */
  getSourceInstanceId(): string
  /** 读取本地迁移指针 JSON 文本（无则 null） */
  loadMigrationPointer(): string | null
  /** 写入本地迁移指针 JSON 文本（null 表示删除） */
  saveMigrationPointer(value: string | null): void
  /** 在实例写互斥边界内一次性捕获一致业务数据与图片并暂存，返回快照 ID 与清单 */
  captureMigrationSnapshot(sourceInstanceId: string): Promise<{ snapshotId: string; manifest: SnapshotManifest }>
  /** 读取快照清单（校验 snapshotId 匹配与结构） */
  loadMigrationManifest(snapshotId: string): SnapshotManifest | null
  /** 校验清单声明的所有暂存分片与图片文件是否存在 */
  hasMigrationSnapshotFiles(manifest: SnapshotManifest): boolean
  /** 按文件名白名单/SHA-256/大小核验后读取暂存字节 */
  readMigrationStagedFile(request: { snapshotId: string; fileName: string; sha256: string; sizeBytes: number }): Uint8Array
  /** 读取已上传图片 ID 进度 */
  readMigrationProgress(snapshotId: string): string[]
  /** 写入已上传图片 ID 进度 */
  writeMigrationProgress(request: { snapshotId: string; uploadedImageIds: string[] }): void
  /** 删除指定快照暂存目录（白名单 UUID 校验，不接受外部路径） */
  discardMigrationSnapshot(snapshotId: string): void
}
