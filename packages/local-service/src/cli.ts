#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createLocalService, type LocalService } from './service.ts'

interface CliOptions {
  readonly command: string
  readonly dataDir?: string
  readonly count: number
}

function parseArgs(argv: string[]): CliOptions {
  const positional: string[] = []
  let dataDir: string | undefined
  let count = 20
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--data-dir') dataDir = argv[++i]
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length)
    else if (arg === '--count') count = Number(argv[++i])
    else if (arg.startsWith('--count=')) count = Number(arg.slice('--count='.length))
    else positional.push(arg)
  }
  const command = positional[0] ?? 'help'
  return { command, ...(dataDir !== undefined ? { dataDir } : {}), count }
}

const USAGE = `IMS 本地服务独立 Node 入口（无 Electron、无 HTTP 监听）

用法：
  node packages/local-service/src/cli.ts <init|stats|seed|verify> --data-dir <目录> [--count N]

子命令：
  init    初始化数据目录与业务迁移（含旧图片目录迁移与回收区清理），打印状态摘要后关闭
  stats   打印当前业务行数、库存、精确金额分汇总与图片摘要
  seed    使用真实本地服务事务创建 N 条带颜色/箱规/图片的确定性测试货品
  verify  执行完整自检验证：CRUD、冲突、图片补偿、撤销隔离、删除恢复、关闭与重开后校验数据与图片摘要一致
`

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBytes, data])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.byteLength)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function makeTinyPng(seed: number): Uint8Array {
  const width = 4, height = 4, rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * rowLength + 1 + x * 3
      raw[offset] = (seed * 31 + x * 10) % 256
      raw[offset + 1] = (seed * 17 + y * 20) % 256
      raw[offset + 2] = 180
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function summarize(service: LocalService) {
  service.ready()
  const page = service.listGoodsPage({ page: 1, pageSize: 100 })
  const dir = join(service.dataDir, 'goods-images')
  const imageFiles = existsSync(dir) ? readdirSync(dir).sort() : []
  return {
    schemaVersion: (service.database.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v,
    goodsCount: page.overview.total,
    colorCount: page.overview.colors,
    totalStock: page.overview.stock,
    totalValueCents: page.overview.totalValueCents,
    imageFiles
  }
}

function buildSeedInput(index: number) {
  return {
    articleNumber: `CLI-${String(1000 + index)}`,
    name: `命令行测试货品 ${index + 1}`,
    unitPrice: 12.34 + index,
    cartonSize: '20*10*5',
    volume: 0.001,
    capacity: 10,
    weight: 0.25,
    image: { kind: 'replace' as const, extension: 'png', data: makeTinyPng(index + 1) },
    colors: [
      { code: `CLI-${1000 + index}-A`, colorName: '红', colorNameSource: 'input' as const, colorHex: '#CC2233', stock: 3, unitPrice: 12.34 + index, weight: 0.25 },
      { code: `CLI-${1000 + index}-B`, colorName: '蓝', colorNameSource: 'input' as const, colorHex: '#2233CC', stock: 5, unitPrice: 12.34 + index, weight: 0.25 }
    ]
  }
}

async function runVerify(service: LocalService) {
  const ctx = { source: 'local' as const, generation: 0, undoContextId: 'cli-verify' }
  service.initialize()
  service.initialize() // 幂等初始化
  assert.equal(service.status, 'ready')

  // 1. 增删改查与图片摘要
  const created = await service.goods.create(ctx, buildSeedInput(900))
  assert.equal(created.ok, true, created.ok ? '' : created.message)
  const goods = created.goods
  assert.ok(goods.imageUrl)
  const fileName = service.images.fileNameFromUrl(goods.imageUrl!)
  const imageHashBefore = sha256Hex(service.images.readSync(fileName)!.bytes)

  const duplicate = await service.goods.create(ctx, buildSeedInput(900))
  assert.equal(duplicate.ok, false, 'duplicate articleNumber rejected')

  const editDraft = {
    ...buildSeedInput(900),
    name: '验证更新名称',
    image: { kind: 'keep' as const },
    colors: goods.colors.map((color) => ({
      id: color.id, code: color.code, colorName: color.colorName, colorNameSource: color.colorNameSource,
      colorHex: color.colorHex, colorHexSource: color.colorHexSource,
      stock: color.stock, unitPrice: color.unitPrice, weight: color.weight,
      image: { kind: 'keep' as const }
    }))
  }
  const updated = await service.goods.update(ctx, goods.id, editDraft)
  assert.equal(updated.ok, true, updated.ok ? '' : updated.message)
  assert.equal(updated.goods.name, '验证更新名称')

  // 2. 库存修改与撤销隔离
  const stocked = await service.goods.updateStock(ctx, goods.id, [{ id: goods.colors[0].id, stock: 50 }, { id: goods.colors[1].id, stock: 50 }])
  assert.equal(stocked.ok, true, stocked.ok ? '' : stocked.message)
  assert.equal(stocked.goods.stock, 100)
  const undoneStock = await service.goods.undo(ctx)
  assert.equal(undoneStock.ok, true)
  assert.equal((await service.goods.list(ctx)).find((g) => g.id === goods.id)?.stock, 8, 'stock undo restored previous stocks')

  // 3. 删除进回收站 + 撤销恢复文件字节
  await service.goods.remove(ctx, goods.id)
  assert.equal((await service.goods.list(ctx)).length, 0)
  const undoDelete = await service.goods.undo(ctx)
  assert.equal(undoDelete.ok, true, JSON.stringify(undoDelete))
  assert.equal(sha256Hex(service.images.readSync(fileName)!.bytes), imageHashBefore, 'restored image bytes identical after undo')

  const beforeClose = summarize(service)
  service.close()
  service.close() // 幂等关闭
  assert.equal(service.isOpen, false)

  // 4. 从磁盘重新打开并验证行数、金额、图片摘要完全一致
  service.initialize()
  service.ready()
  const afterReopen = summarize(service)
  assert.deepEqual(afterReopen, beforeClose, 'summary after close and reopen matches before close')

  // 5. 导入预览与基线写入（纯本地服务内部接口）
  const preview = service.previewGoodsBatch([{ ...buildSeedInput(901), image: { kind: 'keep' } }])
  assert.equal(preview.summary.createdGoodsCount, 1)
  const imported = await service.importGoodsBatch(
    [{ ...buildSeedInput(901), image: { kind: 'keep' } }],
    preview.baseline
  )
  assert.equal(imported.createdGoodsCount, 1)
  service.close()

  // 再重开确认导入已持久化
  service.initialize()
  const finalSummary = summarize(service)
  service.close()
  return { ok: true, beforeClose, afterReopen, finalGoodsCount: finalSummary.goodsCount }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.command === 'help' || options.command === '--help' || options.command === '-h') {
    process.stdout.write(USAGE)
    return
  }
  if (!options.dataDir) {
    process.stderr.write(`必须显式指定 --data-dir，避免误写真实用户目录。\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (!Number.isSafeInteger(options.count) || options.count < 1 || options.count > 1000) {
    process.stderr.write('count 须为 1–1000 的整数\n')
    process.exitCode = 2
    return
  }

  const service = createLocalService({ dataDir: resolve(options.dataDir) })
  try {
    if (options.command === 'init') {
      const info = service.initialize()
      const summary = summarize(service)
      service.close()
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'init', filePath: info.filePath, ...summary }, null, 2)}\n`)
    } else if (options.command === 'stats') {
      service.initialize()
      const summary = summarize(service)
      service.close()
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'stats', ...summary }, null, 2)}\n`)
    } else if (options.command === 'seed') {
      service.initialize()
      const ctx = { source: 'local' as const, generation: 0, undoContextId: 'cli-seed' }
      let created = 0
      let skipped = 0
      for (let i = 0; i < options.count; i += 1) {
        const result = await service.goods.create(ctx, buildSeedInput(i))
        if (result.ok) created += 1
        else skipped += 1
      }
      const summary = summarize(service)
      service.close()
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'seed', created, skipped, summary }, null, 2)}\n`)
    } else if (options.command === 'verify') {
      const result = await runVerify(service)
      process.stdout.write(`${JSON.stringify({ command: 'verify', ...result }, null, 2)}\n`)
    } else {
      process.stderr.write(`未知子命令：${options.command}\n${USAGE}`)
      process.exitCode = 2
    }
  } finally {
    service.close()
  }
}

main().catch((error) => {
  process.stderr.write(`本地服务入口执行失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
