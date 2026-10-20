import ExcelJS from 'exceljs'
import { EXPORT_FIELDS, type ExportField, type ExportFormat } from '../shared/goods-transfer'

export type TransferCell = string | number
export interface ExportDocument {
  fields: ExportField[]
  rows: TransferCell[][]
  format: ExportFormat
  title: string
}

const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!
)
export const fieldDefinition = (key: ExportField) => EXPORT_FIELDS.find((field) => field.key === key)!
export const isImageField = (key: ExportField) => 'image' in fieldDefinition(key)

export function documentHtml(document: ExportDocument): string {
  const cell = (value: TransferCell, field: ExportField) => isImageField(field) && value
    ? `<img src="${escapeHtml(value)}" alt="${escapeHtml(fieldDefinition(field).label)}">`
    : escapeHtml(value === '' ? '—' : value)
  const content = document.format === 'xlsx'
    ? `<table><thead><tr>${document.fields.map((field) => `<th>${escapeHtml(fieldDefinition(field).label)}</th>`).join('')}</tr></thead>
      <tbody>${document.rows.map((row) => `<tr>${row.map((value, index) => `<td>${cell(value, document.fields[index])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : `<main>${document.rows.map((row, index) => `<article><h2>货品资料 · ${index + 1}</h2><dl>${row.map((value, column) =>
      `<div><dt>${escapeHtml(fieldDefinition(document.fields[column]).label)}</dt><dd>${cell(value, document.fields[column])}</dd></div>`
    ).join('')}</dl></article>`).join('')}</main>`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>${escapeHtml(document.title)}</title><style>
    *{box-sizing:border-box}body{margin:0;padding:24px;background:#fff;color:#172c29;font:12px/1.5 -apple-system,BlinkMacSystemFont,'Microsoft YaHei','Noto Sans CJK SC',sans-serif}
    h1{font-size:22px;margin:0 0 6px}p{color:#60706b;margin:0 0 20px}table{border-collapse:collapse;min-width:100%;font-size:11px}
    th,td{text-align:left;border:1px solid #d8e2de;padding:9px 12px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:90px}
    th{background:#eaf3ef;color:#275f4b}tr{break-inside:avoid}thead{display:table-header-group}img{display:block;max-width:100%;width:96px;height:80px;object-fit:contain}
    main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}article{border:1px solid #cddfd5;border-radius:9px;padding:18px;break-inside:avoid;align-self:start}
    h2{font-size:14px;margin:0 0 12px;color:#28684d}dl{margin:0}dl>div{display:grid;grid-template-columns:108px minmax(0,1fr);gap:10px;border-top:1px solid #edf1ef;padding:5px 0}
    dt{color:#66766f}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere} @page{size:A4;margin:12mm}
    @media print{body{padding:0}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
    </style></head><body><h1>${escapeHtml(document.title)}</h1><p>共 ${document.rows.length} 条记录</p>${content}</body></html>`
}

export async function documentWorkbook(document: ExportDocument): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = '货品管理'
  const sheet = workbook.addWorksheet('货品数据', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = document.fields.map((key) => ({ header: fieldDefinition(key).label, key, width: isImageField(key) ? 18 : 24 }))
  sheet.getRow(1).height = 28
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF287252' } }
  })
  for (const [index, values] of document.rows.entries()) {
    const row = sheet.addRow(values.map((value, column) => isImageField(document.fields[column]) ? '' : value))
    row.alignment = { vertical: 'middle', wrapText: true }
    for (const [column, value] of values.entries()) {
      const key = document.fields[column]
      if (isImageField(key) && typeof value === 'string' && value.startsWith('data:image/png;base64,')) {
        const imageId = workbook.addImage({ base64: value, extension: 'png' })
        sheet.addImage(imageId, { tl: { col: column + 0.1, row: index + 1.1 }, ext: { width: 96, height: 80 } })
        row.height = 72
      } else if (typeof value === 'number') {
        row.getCell(column + 1).numFmt = key.toLowerCase().includes('price') ? '0.00' : '0.######'
      }
    }
  }
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: document.fields.length } }
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
