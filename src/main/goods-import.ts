import ExcelJS from 'exceljs'
import type { GoodsInput } from '../shared/goods'
import { IMPORT_FIELDS, type ImportIssue, type ImportPreview } from '../shared/goods-transfer'
import { validateGoodsBatch } from './goods'

export const IMPORT_HEADERS = IMPORT_FIELDS.map((field) => field.label)
const NUMERIC_FIELDS = new Set(['unitPrice', 'volume', 'weight', 'colorStock', 'colorUnitPrice', 'colorVolume', 'colorWeight'])

export async function parseImport(buffer: Buffer): Promise<{ inputs: GoodsInput[]; preview: Omit<ImportPreview, 'token' | 'fileName'> }> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(buffer).buffer)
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
  for (const label of ['货号', '颜色编码', '颜色色值']) {
    if (!headers.has(label)) throw new Error(`缺少必填列：${label}，请下载导入模板`)
  }
  const issues: ImportIssue[] = []
  const rows: (string | number)[][] = []
  const groups = new Map<string, { input: GoodsInput; row: number }>()
  const codes = new Set<string>()
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber)
    if (!row.hasValues) continue
    const values: Record<string, string | number> = {}
    try {
      for (const field of IMPORT_FIELDS) {
        const column = headers.get(field.label)
        const raw = column ? row.getCell(column).value : null
        // Formula caches, hyperlinks and rich text must not silently become imported identifiers or values.
        if (raw !== null && typeof raw !== 'string' && typeof raw !== 'number') throw new Error(`${field.label}必须为文字或数值，不支持公式`)
        const text = typeof raw === 'string' ? raw.trim() : raw
        if (NUMERIC_FIELDS.has(field.key)) {
          const fallback = field.key.startsWith('color') && field.key !== 'colorStock'
            ? values[field.key.slice(5, 6).toLowerCase() + field.key.slice(6)] ?? 0 : 0
          if (text !== null && text !== '' && typeof text === 'string' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw new Error(`${field.label}必须为非负数`)
          values[field.key] = text === null || text === '' ? fallback : Number(text)
        } else values[field.key] = text ?? ''
      }
      rows.push(IMPORT_FIELDS.map((field) => values[field.key]))
      const input: GoodsInput = {
        articleNumber: String(values.articleNumber), name: String(values.name), image: { kind: 'keep' },
        unitPrice: Number(values.unitPrice), volume: Number(values.volume), weight: Number(values.weight),
        colors: [{ code: String(values.code), colorName: String(values.colorName), colorHex: String(values.colorHex),
          stock: Number(values.colorStock), unitPrice: Number(values.colorUnitPrice), volume: Number(values.colorVolume), weight: Number(values.colorWeight) }]
      }
      // Reuse create validation, including existing identifiers and numeric precision.
      validateGoodsBatch([input])
      if (codes.has(input.colors[0].code)) throw new Error(`颜色编码重复：${input.colors[0].code}`)
      codes.add(input.colors[0].code)
      const previous = groups.get(input.articleNumber)
      if (previous) {
        if (['name', 'unitPrice', 'volume', 'weight'].some((key) => previous.input[key as keyof GoodsInput] !== input[key as keyof GoodsInput])) {
          throw new Error(`同一货号的货品名称、单价、体积和重量必须一致（与第 ${previous.row} 行冲突）`)
        }
        previous.input.colors.push(input.colors[0])
      } else groups.set(input.articleNumber, { input, row: rowNumber })
    } catch (error) {
      issues.push({ row: rowNumber, message: error instanceof Error ? error.message : '数据无效' })
    }
  }
  const inputs = [...groups.values()].map((group) => group.input)
  if (issues.length === 0) {
    try { validateGoodsBatch(inputs) } catch (error) {
      issues.push({ row: 0, message: error instanceof Error ? error.message : '数据无效' })
    }
  }
  return { inputs, preview: { rows, issues, goodsCount: groups.size, colorCount: inputs.reduce((sum, input) => sum + input.colors.length, 0) } }
}

export async function importTemplateWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = IMPORT_FIELDS.map((field) => ({ header: field.label, key: field.key, width: 24 }))
  sheet.getRow(1).font = { bold: true }
  // Identifiers are text, so leading zeros remain intact when users fill the template.
  for (const field of IMPORT_FIELDS.filter((field) => !NUMERIC_FIELDS.has(field.key))) sheet.getColumn(field.key).numFmt = '@'
  const instructions = workbook.addWorksheet('填写说明')
  instructions.getColumn(1).width = 115
  for (const text of [
    '在「货品数据」工作表填写，一行代表一种颜色；同一货号的多种颜色分行填写。',
    '必填：货号、颜色编码、颜色色值（#RRGGBB）。货号和颜色编码按文本填写以保留前导零。',
    '同一货号的货品名称、单价、体积、重量必须一致；颜色编码在全库内唯一。',
    '货品数值、颜色库存留空默认为 0；颜色单价、体积、重量留空继承货品值。',
    '单价为元（最多 2 位小数）；体积为 cm³、重量为 g（最多 6 位小数）；库存为非负整数。',
    '仅新增货品，不覆盖现有货号或颜色。图片不通过 Excel 导入，请在导入后编辑上传。',
    '不支持公式。每次最多 10000 行、20 MB，整批校验通过并确认后才写入。'
  ]) instructions.addRow([text])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
