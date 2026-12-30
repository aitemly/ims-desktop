import {
  DEFAULT_COLOR_HEX,
  EXPORT_FIELDS,
  IMPORT_FIELDS,
  exportValue,
  normalizeCartonSize,
  volumeFromCartonSize,
  type Color,
  type ExportField,
  type ExportRequest,
  type Goods,
  type GoodsInput,
  type ImportChange,
  type ImportField,
  type ImportPreview,
  type ImportRow,
  type ImportSummary
} from '@ims/contracts'

export interface MockPlannedImport {
  readonly articleNumber: string
  readonly existingId: number | null
  readonly input: GoodsInput
}

export interface MockImportPlanResult {
  readonly preview: Omit<ImportPreview, 'token' | 'fileName'>
  readonly plans: MockPlannedImport[]
}

function csvEscape(value: string | number): string {
  const text = String(value ?? '')
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  return [headers.map(csvEscape).join(','), ...rows.map((row) => row.map(csvEscape).join(','))].join('\n')
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') { cell += '"'; i += 1 }
        else inQuotes = false
      } else cell += ch
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell); cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1
      row.push(cell); cell = ''
      if (row.some((item) => item.trim() !== '')) rows.push(row)
      row = []
    } else {
      cell += ch
    }
  }
  row.push(cell)
  if (row.some((item) => item.trim() !== '')) rows.push(row)
  return rows
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

const EXPORT_LABELS = new Map<string, string>(EXPORT_FIELDS.map((field) => [field.key, field.label]))

export function buildMockExport(request: ExportRequest, allGoods: readonly Goods[]) {
  const byId = new Map(allGoods.map((g) => [g.id, g]))
  const selected = request.goodsIds.map((id) => byId.get(id)).filter((item): item is Goods => Boolean(item))
  const headers = request.fields.map((field) => EXPORT_LABELS.get(field) ?? field)
  const records: Array<{ item: Goods; color?: Color }> = []
  for (const item of selected) {
    if (request.dimension === 'color') for (const color of item.colors) records.push({ item, color })
    else records.push({ item })
  }
  const rows = records.map(({ item, color }) => request.fields.map((field) => exportValue(item, color, field)))
  const title = request.dimension === 'color' ? '颜色明细' : '货品资料'
  const html = `<div class="export-mock-document"><h1>${escapeHtml(title)}</h1><table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((v) => `<td>${escapeHtml(String(v))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  // 模拟导出明确使用 .csv / .html 后缀，不伪造二进制 .xlsx 或 PDF
  const fileName = request.format === 'pdf' ? `${title}-mock.html` : `${title}-mock.csv`
  const textContent = request.format === 'pdf' ? `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>${html}` : toCsv(headers, rows)
  return { html, rowCount: rows.length, goodsCount: selected.length, fileName, textContent }
}

const CSV_COLUMN_ALIASES: Record<string, ImportField> = {
  货号: 'articleNumber',
  货品名称: 'name',
  颜色编码: 'code',
  颜色名称: 'colorName',
  颜色色值: 'colorHex',
  颜色库存: 'colorStock',
  '颜色单价（元）': 'colorUnitPrice',
  颜色单价: 'colorUnitPrice',
  '货品单价（元）': 'unitPrice',
  货品单价: 'unitPrice',
  '货品箱规（cm）': 'cartonSize',
  箱规: 'cartonSize'
}

/** 内置样例行（纯模拟 CSV，不伪造二进制 Excel） */
export const DEFAULT_MOCK_IMPORT_CSV = [
  '货号,货品名称,颜色编码,颜色名称,颜色色值,颜色库存,货品单价（元）,颜色单价（元）',
  'MOCK-IMP-001,模拟导入帆布包,MOCK-IMP-001-R,红色,#C81020,20,39.5,39.5',
  'MOCK-IMP-001,模拟导入帆布包,MOCK-IMP-001-B,蓝色,#1D4ED8,15,39.5,39.5',
  'MOCK-IMP-002,模拟导入收纳箱,MOCK-IMP-002-G,绿色,#15803D,10,59,59'
].join('\n')

function colorInputFromValues(map: Map<string, string>, fallbackUnitPrice: number): GoodsInput['colors'][number] | null {
  const code = (map.get('code') ?? '').trim()
  if (!code) return null
  const stock = Number(map.get('colorStock') || '0')
  const unitPrice = Number(map.get('colorUnitPrice') || map.get('unitPrice') || fallbackUnitPrice)
  const hex = (map.get('colorHex') || DEFAULT_COLOR_HEX).toUpperCase()
  return {
    code,
    colorName: map.get('colorName') ?? '',
    colorNameSource: 'input',
    colorHex: hex,
    colorHexSource: 'input',
    image: { kind: 'keep' },
    stock,
    unitPrice,
    weight: 0.25
  }
}

/** 将模拟 CSV 按货号合并为 GoodsInput，再用与真实 planGoodsImport 相同的规则生成预览与统计。 */
export function buildMockImportPlan(text: string, currentGoods: readonly Goods[]): MockImportPlanResult {
  const table = parseCsv(text)
  const headers = (table[0] ?? []).map((label) => CSV_COLUMN_ALIASES[label.trim()] ?? null)
  const emptySummary: ImportSummary = { createdGoodsCount: 0, updatedGoodsCount: 0, createdColorCount: 0, updatedColorCount: 0, unchangedRowCount: 0 }
  if (!headers.includes('articleNumber') || !headers.includes('code')) {
    return {
      preview: {
        goodsCount: 0, colorCount: 0, rows: [], summary: emptySummary,
        issues: [{ row: 1, message: '模拟 CSV 缺少「货号」或「颜色编码」列' }]
      },
      plans: []
    }
  }

  const byArticle = new Map(currentGoods.map((g) => [g.articleNumber, g]))
  const issues: Array<{ row: number; message: string }> = []
  const groups = new Map<string, Array<{ line: number; map: Map<string, string> }>>()
  table.slice(1).forEach((cells, index) => {
    const line = index + 2
    const map = new Map<string, string>()
    headers.forEach((key, col) => { if (key) map.set(key, (cells[col] ?? '').trim()) })
    const article = map.get('articleNumber') ?? ''
    if (!article) {
      issues.push({ row: line, message: '货号不能为空' })
      return
    }
    const list = groups.get(article) ?? []
    list.push({ line, map })
    groups.set(article, list)
  })

  const summary: ImportSummary = { ...emptySummary }
  const previewRows: ImportRow[] = []
  const plans: MockPlannedImport[] = []

  for (const [articleNumber, rows] of groups) {
    const first = rows[0]!.map
    const existing = byArticle.get(articleNumber)
    const cartonSize = (first.get('cartonSize') || existing?.cartonSize) ?? ''
    if (normalizeCartonSize(cartonSize) === null) issues.push({ row: rows[0]!.line, message: `货品箱规格式无效：${cartonSize}` })

    const colorsByCode = new Map<string, GoodsInput['colors'][number]>()
    const rowMeta: Array<{ line: number; code: string }> = []
    for (const row of rows) {
      const color = colorInputFromValues(row.map, Number(first.get('unitPrice') || 10))
      if (!color) {
        issues.push({ row: row.line, message: '颜色编码不能为空' })
        continue
      }
      if (!/^#[0-9A-F]{6}$/.test(color.colorHex)) issues.push({ row: row.line, message: `颜色色值无效：${color.colorHex}` })
      if (!Number.isSafeInteger(color.stock) || color.stock < 0) issues.push({ row: row.line, message: `库存须为非负整数：${color.stock}` })
      colorsByCode.set(color.code, color)
      rowMeta.push({ line: row.line, code: color.code })
    }

    const goodsInput: GoodsInput = {
      name: (first.get('name') || existing?.name) || articleNumber,
      articleNumber,
      unitPrice: Number(first.get('unitPrice') || existing?.unitPrice || 10),
      cartonSize,
      volume: volumeFromCartonSize(cartonSize) ?? existing?.volume ?? 0,
      capacity: existing?.capacity ?? 0,
      weight: existing?.weight ?? 0.25,
      image: { kind: 'keep' },
      colors: [...colorsByCode.values()].map((c) => {
        const prev = existing?.colors.find((ec) => ec.code === c.code)
        return prev ? { ...c, id: prev.id } : c
      })
    }
    if (!Number.isFinite(goodsInput.unitPrice) || goodsInput.unitPrice < 0) {
      issues.push({ row: rows[0]!.line, message: '货品单价须为非负数值' })
    }

    const colorsByCodeExisting = new Map(existing?.colors.map((c) => [c.code, c] as const))
    const goodsChanged = !existing || goodsInput.name !== existing.name || goodsInput.unitPrice !== existing.unitPrice ||
      goodsInput.cartonSize !== existing.cartonSize || goodsInput.volume !== existing.volume ||
      goodsInput.capacity !== existing.capacity || goodsInput.weight !== existing.weight

    let groupHasChanged = false
    let groupHasInvalid = false
    for (const meta of rowMeta) {
      const color = goodsInput.colors.find((c) => c.code === meta.code)!
      const previous = colorsByCodeExisting.get(color.code)
      const values: (string | number)[] = IMPORT_FIELDS.map((field) => {
        if (field.key === 'code') return color.code
        if (field.key === 'colorName') return color.colorName
        if (field.key === 'colorHex') return color.colorHex
        if (field.key === 'colorStock') return color.stock
        if (field.key === 'colorUnitPrice') return color.unitPrice
        if (field.key === 'colorWeight') return color.weight
        if (field.key === 'imageUrl') return existing?.imageUrl ?? ''
        if (field.key === 'colorImageUrl') return previous?.imageUrl ?? ''
        return goodsInput[field.key as 'articleNumber' | 'name' | 'unitPrice' | 'cartonSize' | 'volume' | 'capacity' | 'weight']
      })
      const changes: ImportChange[] = []
      IMPORT_FIELDS.forEach((field, idx) => {
        const before: string | number | null = !existing || (field.dimension === 'color' && !previous)
          ? null
          : exportValue(existing, previous, field.key as ExportField)
        if (before !== values[idx]) changes.push({ field: field.key, before, after: values[idx] })
      })
      const changed = !previous || previous.colorName !== color.colorName || previous.colorHex !== color.colorHex ||
        previous.stock !== color.stock || previous.unitPrice !== color.unitPrice
      let action: ImportRow['action'] = !existing ? 'create-goods' : !previous ? 'create-color' : goodsChanged || changed ? 'update' : 'unchanged'
      if (issues.some((issue) => issue.row === meta.line)) { action = 'invalid'; groupHasInvalid = true }
      if (action !== 'unchanged' && action !== 'invalid') groupHasChanged = true
      if (action === 'unchanged') summary.unchangedRowCount += 1
      previewRows.push({ row: meta.line, action, values, changes })
    }

    if (existing) {
      if (groupHasChanged) summary.updatedGoodsCount += 1
      for (const color of goodsInput.colors) {
        if (!colorsByCodeExisting.has(color.code) && !groupHasInvalid) summary.createdColorCount += 1
      }
    } else {
      if (!groupHasInvalid) summary.createdGoodsCount += 1
      if (!groupHasInvalid) summary.createdColorCount += goodsInput.colors.length
    }
    if (!groupHasInvalid) plans.push({ articleNumber, existingId: existing?.id ?? null, input: goodsInput })
  }

  // 行级变化颜色计数对齐真实计划：按 create-color / update 行粗计仅用于展示，createColorCount 由上方新颜色数给出
  for (const row of previewRows) {
    if (row.action === 'update') {
      const beforeColorChanged = row.changes.some((c) => c.field === 'colorStock' || c.field === 'colorUnitPrice' || c.field === 'colorName' || c.field === 'colorHex')
      if (beforeColorChanged) summary.updatedColorCount += 1
    }
  }

  const articles = new Set<string>()
  for (const row of previewRows) {
    const articleIdx = IMPORT_FIELDS.findIndex((f) => f.key === 'articleNumber')
    articles.add(String(row.values[articleIdx]))
  }

  return {
    preview: {
      goodsCount: articles.size,
      colorCount: previewRows.length,
      rows: previewRows,
      summary,
      issues
    },
    plans: issues.length === 0 ? plans : []
  }
}
