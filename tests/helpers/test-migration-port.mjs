import { existsSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join, resolve, sep } from 'node:path'
import {
  buildLocalMigrationSnapshotSync,
  readSnapshotManifestSync,
  readSnapshotProgressSync,
  readVerifiedStagedFile,
  writeSnapshotProgressSync
} from '@ims/local-service/migration/snapshot'

/**
 * 测试夹具专用的 LocalMigrationStagingPort 适配器（非生产代码）：
 * 让 migration.test / 集成测试继续使用内存目录夹具或临时 SQLite 指针表，同时通过协调器的纯数据端口接口运行。
 */
export function createTestLocalMigrationPort({
  goods,
  readImageSync,
  stagingRootDir,
  sourceInstanceId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  pointerStore
}) {
  const root = resolve(stagingRootDir)
  const getGoods = typeof goods === 'function' ? goods : () => goods
  const validId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  const dirFor = (id) => {
    if (!validId(id)) return null
    const target = resolve(root, id)
    return target.startsWith(root + sep) ? target : null
  }
  return {
    getMigrationStats: async () => {
      const items = getGoods()
      const urls = new Set()
      for (const item of items) {
        if (item.imageUrl) urls.add(item.imageUrl)
        for (const color of item.colors) if (color.imageUrl) urls.add(color.imageUrl)
      }
      return { goodsCount: items.length, colorCount: items.reduce((s, i) => s + i.colors.length, 0), imageCount: urls.size }
    },
    getSourceInstanceId: async () => sourceInstanceId,
    loadMigrationPointer: async () => pointerStore.load(),
    saveMigrationPointer: async (value) => { pointerStore.save(value) },
    captureMigrationSnapshot: async (srcId) => {
      const snapshotId = randomUUID()
      const dir = dirFor(snapshotId)
      try {
        const { manifest } = buildLocalMigrationSnapshotSync({
          goods: getGoods(), sourceInstanceId: srcId, stagingDir: dir, snapshotId, readImageSync
        })
        return { snapshotId, manifest }
      } catch (error) {
        if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
        throw error
      }
    },
    loadMigrationManifest: async (snapshotId) => {
      const dir = dirFor(snapshotId)
      if (!dir || !existsSync(dir)) return null
      const manifest = readSnapshotManifestSync(dir)
      return manifest && manifest.snapshotId === snapshotId ? manifest : null
    },
    hasMigrationSnapshotFiles: async (manifest) => {
      const dir = manifest && dirFor(manifest.snapshotId)
      if (!dir || !existsSync(dir)) return false
      return manifest.chunks.every((c) => basename(c.fileName) === c.fileName && existsSync(join(dir, c.fileName))) &&
        manifest.images.every((i) => basename(i.fileName) === i.fileName && existsSync(join(dir, i.fileName)))
    },
    readMigrationStagedFile: async (req) => {
      const dir = dirFor(req.snapshotId)
      if (!dir) throw new Error('invalid snapshotId')
      return new Uint8Array(readVerifiedStagedFile(dir, req.fileName, req.sha256, req.sizeBytes))
    },
    readMigrationProgress: async (snapshotId) => {
      const dir = dirFor(snapshotId)
      return dir ? [...readSnapshotProgressSync(dir)] : []
    },
    writeMigrationProgress: async (req) => {
      const dir = dirFor(req.snapshotId)
      if (!dir) throw new Error('invalid snapshotId')
      writeSnapshotProgressSync(dir, new Set(req.uploadedImageIds))
    },
    discardMigrationSnapshot: async (snapshotId) => {
      const dir = dirFor(snapshotId)
      if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
  }
}
