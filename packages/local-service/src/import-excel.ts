import ExcelJS from 'exceljs'
import {
  GOODS_IMAGE_EXTENSIONS, GOODS_IMAGE_MAX_BYTES, IMPORT_FIELDS, IMPORT_WRITABLE_FIELDS,
  IMPORT_IMAGE_MAX_TOTAL_BYTES, DEFAULT_COLOR_HEX, isImportImageField, isMeasurementField, exportValue,
  type Goods, type GoodsInput, type GoodsImageChange, type ImportIssue, type ImportPreview, type ImportRow
} from '@ims/contracts'
import { colorNameFromHex } from './color-names.ts'
import { validateGoodsBatch } from './goods.ts'
import { planGoodsImport } from './import-plan.ts'

export const IMPORT_HEADERS = IMPORT_WRITABLE_FIELDS.map((field) => field.label)

const NUMERIC_FIELDS = new Set(['unitPrice', 'capacity', 'weight', 'colorStock', 'colorUnitPrice', 'colorWeight'])

const ARTICLE_INDEX = IMPORT_FIELDS.findIndex((field) => field.key === 'articleNumber')

const CODE_INDEX = IMPORT_FIELDS.findIndex((field) => field.key === 'code')

export interface ImportImageInspection { thumbnail: string; hex: string | null }
export interface ImportImageInspector {
  inspect(data: Uint8Array, extension: string): Promise<ImportImageInspection>
  close(): void
}

export interface GoodsImportParseResult {
  inputs: GoodsInput[]
  baseline: string
  preview: Omit<ImportPreview, 'token' | 'fileName'>
  /** 跨进程预览句柄：预览 inputs 留在服务侧，确认时只传句柄与 baseline */
  previewHandle?: string
}

export class ImportImageDecoderUnavailableError extends Error {
  readonly code = 'IMPORT_IMAGE_DECODER_UNAVAILABLE'
  constructor(message = '当前环境不具备图片解码检查能力，无法预览带图导入') {
    super(message)
    this.name = 'ImportImageDecoderUnavailableError'
  }
}

// Check the ZIP directory before ExcelJS expands the workbook into memory.
export function validateImportArchive(input: Uint8Array): void {
  const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (buffer.length > 20 * 1024 * 1024) throw new Error('Excel 文件不能超过 20 MB')
  let end = -1
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 && offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) { end = offset; break }
  }
  if (end < 0) throw new Error('无效的 .xlsx 文件')
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  if (count > 25000 || offset === 0xffffffff || buffer.readUInt16LE(end + 4) !== 0) throw new Error('Excel 文件结构超出限制，请拆分文件')
  let expanded = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Excel 文件结构损坏')
    expanded += buffer.readUInt32LE(offset + 24)
    if (expanded > 128 * 1024 * 1024) throw new Error('Excel 解压后不能超过 128 MB，请拆分文件')
    const nameLength = buffer.readUInt16LE(offset + 28)
    const next = offset + 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
    if (next > end) throw new Error('Excel 文件结构损坏')
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    if (/^xl\/(richData\/|cellimages\.xml)/i.test(name)) throw new Error('暂不支持「置于单元格」图片，请在 Excel 中转换为浮动图片，将左上角放入对应图片列')
    offset = next
  }
  if (offset !== end) throw new Error('Excel 文件结构无效')
}

interface ImportWorkbookStructure {
  sheet: ExcelJS.Worksheet
  headers: Map<string, number>
  issues: ImportIssue[]
  pictureColumns: Map<string, number>
  pictures: Map<string, { image: Extract<GoodsImageChange, { kind: 'replace' }>; inspection?: ImportImageInspection }>
}

async function loadWorkbookStructure(
  input: Uint8Array,
  decode?: (data: Uint8Array, extension: string) => Promise<ImportImageInspection>
): Promise<ImportWorkbookStructure> {
  validateImportArchive(input)
  const workbook = new ExcelJS.Workbook()
  const bytesBuf = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  await workbook.xlsx.load(Uint8Array.from(bytesBuf).buffer)
  const sheet = workbook.getWorksheet('货品数据') ?? workbook.worksheets[0]
  if (!sheet) throw new Error('Excel 文件中没有工作表')
  if (sheet.rowCount > 10001) throw new Error('每批最多导入 10000 行颜色数据，请拆分文件')
  if (sheet.columnCount > 100) throw new Error('Excel 列数超出限制，请使用导入模板')
  const headers = new Map<string, number>()
  sheet.getRow(1).eachCell((cell, column) => {
    const label = String(cell.value ?? '').trim()
    if (headers.has(label)) throw new Error(`表头重复：${label}`)
    headers.set(label, column)
  })
  for (const label of ['货号', '颜色编码']) {
    if (!headers.has(label)) throw new Error(`缺少必填列：${label}，请下载导入模板`)
  }
  const issues: ImportIssue[] = []
  const pictureColumns = new Map<string, number>()
  const pictures = new Map<string, { image: Extract<GoodsImageChange, { kind: 'replace' }>; inspection?: ImportImageInspection }>()
  const inspections = new Map<number, { image: Extract<GoodsImageChange, { kind: 'replace' }>; inspection?: ImportImageInspection }>()
  let imageBytes = 0
  for (const picture of sheet.getImages()) {
      const row = Math.floor(picture.range.tl.row) + 1
      const column = Math.floor(picture.range.tl.col) + 1
      try {
        if (!Number.isFinite(row) || !Number.isFinite(column) || row < 2 || row > sheet.rowCount || !sheet.getRow(row).hasValues) throw new Error('图片左上角必须放在有货号和颜色编码的数据行内')
        const field = IMPORT_FIELDS.find((field) => isImportImageField(field.key) && headers.get(field.label) === column)
        if (!field || sheet.getCell(row, column).isMerged) throw new Error('图片左上角必须位于「货品主图」或「颜色缩略图」列，图片单元格不能合并')
        const key = `${row}:${field.key}`
        if (pictures.has(key)) throw new Error(`${field.label}同一单元格只能放一张图片`)
        const id = Number(picture.imageId)
        let loaded = inspections.get(id)
        if (!loaded) {
          const media = workbook.getImage(id)
          const extension = media?.extension?.toLowerCase()
          if (!(GOODS_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) throw new Error(`${field.label}格式不支持，请使用 PNG、JPG、WebP 或 GIF`)
          const data = media.buffer ? Buffer.from(media.buffer) : media.base64 ? Buffer.from(media.base64.replace(/^data:[^,]*,/, ''), 'base64') : Buffer.alloc(0)
          if (data.length === 0 || data.length > GOODS_IMAGE_MAX_BYTES) throw new Error(`${field.label}不能为空，且单张不能超过 10 MB`)
          imageBytes += data.length
          if (imageBytes > IMPORT_IMAGE_MAX_TOTAL_BYTES) throw new Error('每批图片总大小不能超过 80 MB')
          const inspected = decode ? await decode(data, extension) : undefined
          loaded = { image: { kind: 'replace', extension, data }, ...(inspected ? { inspection: inspected } : {}) }
          inspections.set(id, loaded)
        }
        pictures.set(key, loaded)
        pictureColumns.set(key, column)
      } catch (error) {
        issues.push({ row: Number.isFinite(row) ? row : 0, message: `第 ${column} 列：${error instanceof Error ? error.message : '图片无效，请重新插入图片'}` })
      }
    }
  return { sheet, headers, issues, pictureColumns, pictures }
}

function assembleImportPreview(
  structure: ImportWorkbookStructure,
  current: readonly Goods[],
  inspections: Readonly<Record<string, ImportImageInspection>>,
  unchangedImage: (change: GoodsImageChange | undefined, imageUrl: string | null | undefined) => boolean,
  pictureErrors: Readonly<Record<string, string>> = {}
): GoodsImportParseResult {
  const { sheet, headers } = structure
  const issues: ImportIssue[] = [...structure.issues]
  const pictures = new Map<string, { image: Extract<GoodsImageChange, { kind: 'replace' }>; inspection: ImportImageInspection }>()
  for (const [key, entry] of structure.pictures) {
    if (Object.prototype.hasOwnProperty.call(pictureErrors, key)) {
      issues.push({ row: Number(key.split(':')[0]) || 0, message: `第 ${structure.pictureColumns.get(key) ?? 0} 列：${pictureErrors[key]}` })
      continue
    }
    const inspected = entry.inspection ?? inspections[key]
    if (!inspected) throw new ImportImageDecoderUnavailableError()
    pictures.set(key, { image: entry.image, inspection: inspected })
  }
  let rows: ImportRow[] = []
  const baselineGoods: Goods[] = [...current]
  const byArticle = new Map(baselineGoods.map((goods) => [goods.articleNumber, goods]))
  const codeOwners = new Map(baselineGoods.flatMap((goods) => goods.colors.map((color) => [color.code, goods.articleNumber] as const)))
  const groups = new Map<string, { input: GoodsInput; row: number; imageRow?: number; thumbnail?: string }>()
  const codes = new Set<string>()
  const rowNumbers = new Map<string, number>()
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber)
    if (!row.hasValues) continue
    const values: Record<string, string | number> = {}
    try {
      const articleColumn = headers.get('货号')!
      const codeColumn = headers.get('颜色编码')!
      const articleNumber = String(row.getCell(articleColumn).value ?? '').trim()
      const code = String(row.getCell(codeColumn).value ?? '').trim()
      const existing = byArticle.get(articleNumber)
      const existingColor = existing?.colors.find((color) => color.code === code)
      for (const field of IMPORT_WRITABLE_FIELDS) {
        const column = headers.get(field.label)
        const raw = column ? row.getCell(column).value : null
        if (isImportImageField(field.key)) {
          if (raw !== null && (typeof raw !== 'string' || raw.trim() !== '')) throw new Error(`${field.label}请插入浮动图片，不支持路径、链接、公式或单元格图片`)
          continue
        }
        // Formula caches, hyperlinks and rich text must not silently become imported identifiers or values.
        if (raw !== null && typeof raw !== 'string' && typeof raw !== 'number') throw new Error(`${field.label}必须为文字或数值，不支持公式`)
        const text = typeof raw === 'string' ? raw.trim() : raw
        // Empty cells/omitted columns preserve matched values. New records retain template defaults.
        if ((text === null || text === '') && existing && (field.dimension === 'goods' || existingColor)) {
          values[field.key] = exportValue(existing, existingColor, field.key)
          continue
        }
        if (NUMERIC_FIELDS.has(field.key)) {
          const fallback = field.key.startsWith('color') && field.key !== 'colorStock'
            ? values[field.key.slice(5, 6).toLowerCase() + field.key.slice(6)] ?? 0 : 0
          if (text !== null && text !== '' && typeof text === 'string' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw new Error(`${field.label}必须为非负数`)
          values[field.key] = text === null || text === '' ? fallback : Number(text)
        } else values[field.key] = text ?? ''
      }
      const input: GoodsInput = {
        articleNumber: String(values.articleNumber), name: String(values.name), image: pictures.get(`${rowNumber}:imageUrl`)?.image ?? { kind: 'keep' },
        unitPrice: Number(values.unitPrice), cartonSize: String(values.cartonSize), volume: existing?.volume ?? 0, capacity: Number(values.capacity), weight: Number(values.weight),
        colors: [{ code: String(values.code), colorName: String(values.colorName), colorHex: String(values.colorHex), image: pictures.get(`${rowNumber}:colorImageUrl`)?.image,
          stock: Number(values.colorStock), unitPrice: Number(values.colorUnitPrice), weight: Number(values.colorWeight) }]
      }
      const color = input.colors[0]
      const explicit = (label: string) => {
        const column = headers.get(label)
        const value = column ? row.getCell(column).value : null
        return value !== null && String(value).trim() !== ''
      }
      const picture = pictures.get(`${rowNumber}:colorImageUrl`)
      if (picture) {
        color.colorHexSource = explicit('颜色色值') ? 'input' : existingColor?.colorHexSource ?? 'auto'
        color.colorNameSource = explicit('颜色名称') ? 'input' : existingColor?.colorNameSource ?? 'auto'
        if (color.colorHexSource === 'auto') color.colorHex = picture.inspection.hex ?? (existingColor?.colorHex ?? DEFAULT_COLOR_HEX)
      }
      // A hex-only import follows the same automatic naming rule as an image.
      // Explicit names and existing manual names keep their current behavior.
      if (!explicit('颜色名称')) color.colorNameSource = existingColor?.colorNameSource ?? 'auto'
      if (color.colorNameSource === 'auto') color.colorName = colorNameFromHex(color.colorHex) ?? color.colorName
      const [checked] = validateGoodsBatch([input], existing ? [existing] : [])
      const owner = codeOwners.get(checked.colors[0].code)
      if (owner && owner !== checked.articleNumber) throw new Error(`颜色编码已被其他货品使用：${checked.colors[0].code}（所属货号：${owner}）`)
      if (codes.has(input.colors[0].code)) throw new Error(`颜色编码重复：${input.colors[0].code}`)
      codes.add(input.colors[0].code)
      const previous = groups.get(input.articleNumber)
      if (previous) {
        if (['name', 'unitPrice', 'cartonSize', 'capacity', 'weight'].some((key) => previous.input[key as keyof GoodsInput] !== checked[key as keyof GoodsInput])) {
          throw new Error(`同一货号的货品名称、单价、箱规、容量和重量必须一致（与第 ${previous.row} 行冲突）`)
        }
        if (checked.image.kind === 'replace') {
          if (previous.input.image.kind === 'replace' && !Buffer.from(previous.input.image.data).equals(checked.image.data)) throw new Error(`同一货号的货品主图必须一致（与第 ${previous.imageRow} 行冲突）`)
          previous.input.image = checked.image
          previous.imageRow ??= rowNumber
          previous.thumbnail = pictures.get(`${rowNumber}:imageUrl`)?.inspection.thumbnail
        }
        previous.input.colors.push(checked.colors[0])
      } else groups.set(input.articleNumber, { input: checked, row: rowNumber, imageRow: checked.image.kind === 'replace' ? rowNumber : undefined, thumbnail: pictures.get(`${rowNumber}:imageUrl`)?.inspection.thumbnail })
      rowNumbers.set(JSON.stringify([checked.articleNumber, checked.colors[0].code]), rowNumber)
    } catch (error) {
      issues.push({ row: rowNumber, message: error instanceof Error ? error.message : '数据无效' })
    }
  }
  const inputs = [...groups.values()].map((group) => group.input)
  let baseline = ''
  let summary = { createdGoodsCount: 0, updatedGoodsCount: 0, createdColorCount: 0, updatedColorCount: 0, unchangedRowCount: 0 }
  if (inputs.length > 0) {
    try {
      const plan = planGoodsImport(validateGoodsBatch(inputs, baselineGoods), baselineGoods, unchangedImage)
      let previewBytes = 0
      rows = plan.rows.map((row) => {
        const number = rowNumbers.get(JSON.stringify([row.values[ARTICLE_INDEX], row.values[CODE_INDEX]]))!
        const thumbnails = { imageUrl: groups.get(String(row.values[ARTICLE_INDEX]))?.thumbnail, colorImageUrl: pictures.get(`${number}:colorImageUrl`)?.inspection.thumbnail }
        const values = row.values.map((value, index) => {
          const key = IMPORT_FIELDS[index].key
          if (!isImportImageField(key) || value !== '待导入图片') return value
          const thumbnail = thumbnails[key as keyof typeof thumbnails] ?? ''
          previewBytes += thumbnail.length
          if (previewBytes > 16 * 1024 * 1024) throw new Error('图片预览总大小超出限制，请拆分文件')
          return thumbnail
        })
        return { ...row, row: number, values, changes: row.changes.map((change) => ({ ...change, after: values[IMPORT_FIELDS.findIndex((field) => field.key === change.field)] })) }
      }).sort((a, b) => a.row - b.row)
      summary = plan.summary
      baseline = plan.baseline
    } catch (error) {
      issues.push({ row: 0, message: error instanceof Error ? error.message : '数据无效' })
    }
  } else if (issues.length === 0) issues.push({ row: 0, message: '文件中没有可导入的数据' })
  return { inputs, baseline, preview: { rows, issues, summary, goodsCount: groups.size, colorCount: inputs.reduce((sum, input) => sum + input.colors.length, 0) } }
}

/**
 * 纯数据导入预览入口：接收显式当前目录快照与已完成的图片检查结果（跨进程可序列化，无函数/句柄/路径）。
 * 对含图但未提供解码检查的预览显式抛 IMPORT_IMAGE_DECODER_UNAVAILABLE，绝不伪造缩略图或主色。
 */
export async function buildImportPreview(options: {
  readonly buffer: Uint8Array
  readonly current: readonly Goods[]
  readonly inspections?: Readonly<Record<string, ImportImageInspection>>
  /** 外部解码失败的单元格图片错误（key → 错误消息），记入预览 issues 且不纳入导入图片 */
  readonly pictureErrors?: Readonly<Record<string, string>>
}): Promise<GoodsImportParseResult> {
  const structure = await loadWorkbookStructure(options.buffer)
  return assembleImportPreview(structure, options.current, options.inspections ?? {}, (change) => !change || change.kind === 'keep', options.pictureErrors ?? {})
}

/**
 * 扫描工作簿中通过位置/格式/大小校验的待解码图片（纯数据输出，供宿主或进程外解码器处理）。
 */
export async function inspectImportWorkbookPictures(input: Uint8Array): Promise<{
  pictures: Array<{ key: string; extension: string; data: Uint8Array }>
  issues: ImportIssue[]
}> {
  const structure = await loadWorkbookStructure(input)
  const out: Array<{ key: string; extension: string; data: Uint8Array }> = []
  for (const [key, entry] of structure.pictures) out.push({ key, extension: entry.image.extension, data: entry.image.data })
  return { pictures: out, issues: structure.issues }
}

/**
 * 本地服务同进程导入预览：显式注入解码检查器（含图且未提供时显式抛错拒绝）；只传入图片字节检查回调，
 * 不接收数据库句柄或路径。图片解码错误逐格记入预览 issues 并在 finally 关闭解码器。
 */
export async function parseImportWithInspector(
  buffer: Uint8Array,
  inspectorFactory: (() => ImportImageInspector) | undefined,
  current: readonly Goods[],
  unchangedImage: (change: GoodsImageChange | undefined, imageUrl: string | null | undefined) => boolean = (change) => !change || change.kind === 'keep'
): Promise<GoodsImportParseResult> {
  if (!inspectorFactory) {
    const bare = await loadWorkbookStructure(buffer)
    if (bare.pictures.size > 0) throw new ImportImageDecoderUnavailableError()
    return assembleImportPreview(bare, current, {}, unchangedImage)
  }
  const inspector = inspectorFactory()
  try {
    const structure = await loadWorkbookStructure(buffer, (data, extension) => inspector.inspect(data, extension))
    return assembleImportPreview(structure, current, {}, unchangedImage)
  } finally {
    inspector.close()
  }
}

export async function importTemplateWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = IMPORT_WRITABLE_FIELDS.map((field) => ({ header: field.label, key: field.key, width: 24 }))
  sheet.getRow(1).font = { bold: true }
  for (const field of IMPORT_WRITABLE_FIELDS) {
    const column = sheet.getColumn(field.key)
    if (!NUMERIC_FIELDS.has(field.key)) column.numFmt = '@'
    else if (isMeasurementField(field.key)) column.numFmt = '0.####'
    else column.numFmt = ['colorStock', 'capacity'].includes(field.key) ? '0' : '0.00'
  }
  const instructions = workbook.addWorksheet('填写说明')
  instructions.getColumn(1).width = 115
  for (const text of [
    '在「货品数据」工作表填写，一行代表一种颜色；同一货号的多种颜色分行填写。',
    '必填：货号、颜色编码；新增颜色填写颜色色值（#RRGGBB）或提供颜色缩略图自动提色。货号和颜色编码按文本填写以保留前导零。',
    '同一货号的货品名称、单价、箱规、容量、重量必须一致；颜色编码在全库内唯一。',
    '匹配已有记录时，空白字段或未提供的列保留原值；填写 0 可将数值更新为零。新增货品数值、颜色库存留空默认为 0，新增颜色单价、重量留空继承货品值。',
    '箱规按 长*宽*高 填写，例如 75*44*74，尺寸单位 cm、最多 4 位小数；单箱体积由箱规自动计算（m³，最多 4 位小数），无需填写。容量为每箱可装的货品个数，填非负整数，0 表示未设置；所需箱数按总库存除以容量向上取整。重量单位为 g（最多 4 位小数），库存为非负整数。',
    '图片：插入浮动图片，将左上角放在对应数据行的「货品主图」或「颜色缩略图」列内，每格一张。暂不支持置于单元格的图片、图片公式、路径和链接。',
    '同货号主图只需一行放图；多行放图时内容必须一致。空白图片保留原图，相同内容跳过；不能通过导入删除图片。支持 PNG、JPG、WebP、GIF，单张不超过 10 MB、4000 万像素，每批图片总大小不超过 80 MB。',
    '显式色值和名称优先；未填写且来源为自动时，随颜色图提取中央主色、匹配名称，手动来源保留。导出的图片是缩略图，回导不恢复原始分辨率。',
    '按货号＋颜色编码匹配更新，保留其他颜色；预览显示图片及原值与新值，无变化的数据不写入。',
    '不支持公式。每次最多 10000 行、20 MB，整批校验通过并确认后才写入。'
  ]) instructions.addRow([text])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
