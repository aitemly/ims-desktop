import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import { IMPORT_WRITABLE_FIELDS } from '@ims/contracts'
import {
  buildImportPreview,
  createLocalService,
  importTemplateWorkbook,
  inspectImportWorkbookPictures
} from '../src/index.ts'

const dirs = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), `ims-ls-op-${prefix}-`))
  dirs.push(dir)
  return dir
}

const ctx = { source: 'local', generation: 1 }

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}

function makePng(seed) {
  const w = 5, h = 4, rowLength = w * 3 + 1
  const raw = Buffer.alloc(rowLength * h, 0)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = y * rowLength + 1 + x * 3
      raw[o] = (seed * 37 + x * 19) % 256
      raw[o + 1] = (seed * 53 + y * 31) % 256
      raw[o + 2] = 120
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))
  ])
}

test('LocalService.readImageData returns only restricted bytes/contentType and enforces whitelist and size bounds', async () => {
  const dir = await tempDir('img')
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  try {
    const png = makePng(7)
    const fileName = await service.images.save('png', png)
    const data = await service.readImageData({ fileName })
    assert.ok(data)
    assert.deepEqual(Object.keys(data).sort(), ['bytes', 'contentType'])
    assert.equal(data.contentType, 'image/png')
    assert.ok(data.bytes instanceof Uint8Array)
    assert.deepEqual(Buffer.from(data.bytes), png)
    assert.doesNotThrow(() => structuredClone(data), '返回结果必须可被跨进程结构化克隆')

    assert.equal(await service.readImageData({ fileName: '../../outside.png' }), null)
    assert.equal(await service.readImageData({ fileName: 'not-a-uuid.txt' }), null)
    assert.equal(await service.readImageData({ fileName: '' }), null)

    const bigName = `${randomUUID()}.png`
    await writeFile(join(dir, 'goods-images', bigName), Buffer.alloc(10 * 1024 * 1024 + 1, 1))
    assert.equal(await service.readImageData({ fileName: bigName }), null, '超过 10 MiB 的文件必须拒绝返回')

    const badMimeName = `${randomUUID()}.txt`
    await writeFile(join(dir, 'goods-images', badMimeName), png)
    assert.equal(await service.readImageData({ fileName: badMimeName }), null, '非白名单扩展名拒绝')

    const byUrl = await service.readImageByUrlData({ imageUrl: service.images.url(fileName) })
    assert.ok(byUrl && Buffer.from(byUrl.bytes).equals(png))
    assert.equal(await service.readImageByUrlData({ imageUrl: 'ims-image://remote/some-id' }), null)
  } finally {
    service.close()
  }
})

async function workbookWithPictures() {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await importTemplateWorkbook())
  const sheet = workbook.getWorksheet('货品数据')
  const rowValues = (code) => {
    const map = { articleNumber: 'PURE-IMP-01', name: '测试箱', unitPrice: 12.5, cartonSize: '50*40*30', capacity: 100, weight: 2.5, code, colorHex: '#FF0000', stock: 10 }
    return IMPORT_WRITABLE_FIELDS.map((f) => (f.key in map ? map[f.key] : ''))
  }
  sheet.addRow(rowValues('PURE-IMP-A'))
  sheet.addRow(rowValues('PURE-IMP-B'))
  const png1 = makePng(11), png2 = makePng(12)
  const mainCol = IMPORT_WRITABLE_FIELDS.findIndex((f) => f.key === 'imageUrl')
  const colorCol = IMPORT_WRITABLE_FIELDS.findIndex((f) => f.key === 'colorImageUrl')
  const id1 = workbook.addImage({ buffer: png1, extension: 'png' })
  const id2 = workbook.addImage({ buffer: png2, extension: 'png' })
  sheet.addImage(id1, { tl: { col: mainCol + 0.1, row: 1.1 }, ext: { width: 32, height: 32 } })
  sheet.addImage(id2, { tl: { col: colorCol + 0.1, row: 2.1 }, ext: { width: 32, height: 32 } })
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

test('LocalService Excel import supports replaceable inspector, pure-data inspections and explicit no-decoder refusal', async () => {
  const dir = await tempDir('import')
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  try {
    const bytes = await workbookWithPictures()
    let opened = 0, closed = 0, inspectedCount = 0
    const fakeFactory = () => {
      opened += 1
      return {
        async inspect(_data, _ext) {
          inspectedCount += 1
          return { thumbnail: `data:image/png;base64,thumb-${inspectedCount}`, hex: '#123456' }
        },
        close() { closed += 1 }
      }
    }

    const preview = await service.previewImportExcel(bytes, { inspectorFactory: fakeFactory })
    assert.deepEqual(preview.preview.issues, [])
    assert.equal(preview.preview.rows.length, 2)
    assert.equal(opened, 1)
    assert.equal(closed, 1)
    assert.equal(inspectedCount, 2, '两张不同图片各检查一次')
    assert.equal(service.listGoods().length, 0, '预览不落库')

    // 纯数据接口（零函数入参）与注入 inspector 路径产出完全一致的业务输入
    const scanned = await inspectImportWorkbookPictures(bytes)
    assert.equal(scanned.pictures.length, 2)
    assert.ok(scanned.pictures.every((p) => p.key && p.extension === 'png' && p.data instanceof Uint8Array))
    const pureInspections = {}
    let n = 0
    for (const item of scanned.pictures) {
      n += 1
      pureInspections[item.key] = { thumbnail: `data:image/png;base64,thumb-${n}`, hex: '#123456' }
    }
    // fakeFactory 按相同顺序生成 inspections（插入顺序一致）
    assert.deepEqual(Object.keys(pureInspections).length, 2)

    await assert.rejects(
      buildImportPreview({ buffer: bytes, current: [], inspections: {} }),
      (error) => error?.code === 'IMPORT_IMAGE_DECODER_UNAVAILABLE',
      '含图但缺少解码结果时必须显式拒绝'
    )
    await assert.rejects(
      service.previewImportExcel(bytes),
      (error) => error?.code === 'IMPORT_IMAGE_DECODER_UNAVAILABLE',
      '本地服务未配置解码器时含图预览显式拒绝'
    )

    const viaPureData = await buildImportPreview({ buffer: bytes, current: service.listGoods(), inspections: pureInspections })
    assert.deepEqual(viaPureData.preview.issues, [])
    assert.deepEqual(viaPureData.inputs, preview.inputs, '纯数据 inspections 与显式 inspector 路径生成相同业务输入')

    // 可替换图片检查器抛错：逐格记入 issues 且 close 必执行
    let closedOnError = false
    const failingPreview = await service.previewImportExcel(bytes, {
      inspectorFactory: () => ({
        inspect: async () => { throw new Error('自定义解码失败') },
        close: () => { closedOnError = true }
      })
    })
    assert.ok(failingPreview.preview.issues.some((issue) => issue.message.includes('自定义解码失败')))
    assert.equal(closedOnError, true)

    // 确认导入经本地服务事务执行；确认前基线复核拒绝过期基线
    const transfer = service.createImportTransfer({ inspectorFactory: fakeFactory })
    const current = await transfer.previewImport(bytes)
    const stale = await transfer.previewImport(bytes)
    const confirmed = await transfer.confirmImport(current.previewHandle)
    await assert.rejects(transfer.confirmImport(current.previewHandle), { code: 'IMPORT_PREVIEW_EXPIRED' })
    assert.equal(confirmed.goodsCount, 1)
    const afterImport = service.listGoods()
    assert.equal(afterImport.length, 1)
    assert.equal(afterImport[0].colors.length, 2)
    assert.ok(afterImport[0].imageUrl)
    assert.equal(afterImport[0].colors.filter((c) => c.imageUrl).length, 1, '只有插入了缩略图的颜色行拥有颜色图片')
    await assert.rejects(transfer.confirmImport(stale.previewHandle), '过期基线确认必须被拒绝')
    assert.equal(service.listGoods().length, 1, '过期基线拒绝后业务目录不被重复写入')
  } finally {
    service.close()
  }
})

test('LocalService migration restricted port captures snapshot atomically, verifies hashes and rejects path traversal', async () => {
  const dir = await tempDir('migport')
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  try {
    const png = makePng(21)
    const r1 = await service.goods.create(ctx, {
      articleNumber: 'MIG-OP-1', name: '迁移测试箱', image: { kind: 'replace', extension: 'png', data: png },
      unitPrice: 99.95, cartonSize: '50*40*30', capacity: 100, weight: 2.5,
      colors: [{ code: 'MIG-OP-C1', colorName: '红', colorHex: '#FF0000', stock: 5 }]
    })
    const r2 = await service.goods.create(ctx, {
      articleNumber: 'MIG-OP-2', name: '无图测试箱', image: { kind: 'keep' },
      unitPrice: 50, cartonSize: '40*30*20', capacity: 80, weight: 1.2,
      colors: [{ code: 'MIG-OP-C2', colorName: '蓝', colorHex: '#0000FF', stock: 3 }]
    })
    assert.equal(r1.ok, true, r1.ok === false ? r1.message : '')
    assert.equal(r2.ok, true, r2.ok === false ? r2.message : '')

    const port = service.migration
    const sourceId = await port.getSourceInstanceId()
    assert.match(sourceId, /^[0-9a-f-]{36}$/i)
    assert.equal(await port.getSourceInstanceId(), sourceId, '来源实例 ID 持久化稳定')

    await port.saveMigrationPointer('{"version":1}')
    assert.equal(await port.loadMigrationPointer(), '{"version":1}')
    await port.saveMigrationPointer(null)
    assert.equal(await port.loadMigrationPointer(), null)

    const captured = await port.captureMigrationSnapshot(sourceId)
    const { snapshotId, manifest } = captured
    assert.equal(snapshotId, manifest.snapshotId)
    assert.equal(manifest.goodsCount, 2)
    assert.equal(manifest.colorCount, 2)
    assert.equal(manifest.imageCount, 1)
    assert.doesNotThrow(() => structuredClone(captured), '快照返回必须是纯可序列化数据（不含路径或句柄）')
    assert.deepEqual(Object.keys(captured).sort(), ['manifest', 'snapshotId'])

    assert.deepEqual(await port.loadMigrationManifest(snapshotId), manifest)
    assert.equal(await port.hasMigrationSnapshotFiles(manifest), true)
    const chunkBytes = await port.readMigrationStagedFile({
      snapshotId,
      fileName: manifest.chunks[0].fileName,
      sha256: manifest.chunks[0].sha256,
      sizeBytes: manifest.chunks[0].sizeBytes
    })
    assert.ok(chunkBytes instanceof Uint8Array)
    assert.equal(Buffer.from(chunkBytes).toString('utf8').trim().split('\n').length, 2, 'NDJSON 行数与快照货品数一致')

    await port.writeMigrationProgress({ snapshotId, uploadedImageIds: [manifest.images[0].id] })
    assert.deepEqual(await port.readMigrationProgress(snapshotId), [manifest.images[0].id])

    // 目录穿越防护：非法 snapshotId 不解析到暂存根之外
    const outsideSentinel = join(dir, 'sentinel.txt')
    await writeFile(outsideSentinel, 'keep')
    assert.equal(await port.loadMigrationManifest('../../..'), null)
    await assert.rejects(() => port.readMigrationStagedFile({ snapshotId: '../', fileName: 'sentinel.txt', sha256: '', sizeBytes: 0 }))
    await port.discardMigrationSnapshot('..')
    assert.equal(existsSync(outsideSentinel), true)

    // 暂存文件被外部篡改后 SHA/大小核验拒绝
    const stagingChunkPath = join(dir, 'migration-staging', snapshotId, manifest.chunks[0].fileName)
    await writeFile(stagingChunkPath, Buffer.from('{"tampered":true}\n'))
    await assert.rejects(() => port.readMigrationStagedFile({
      snapshotId, fileName: manifest.chunks[0].fileName, sha256: manifest.chunks[0].sha256, sizeBytes: manifest.chunks[0].sizeBytes
    }), /摘要|缺失/)

    await port.discardMigrationSnapshot(snapshotId)
    assert.equal(await port.loadMigrationManifest(snapshotId), null)
    assert.equal(await port.hasMigrationSnapshotFiles(manifest), false)
  } finally {
    service.close()
  }
})
