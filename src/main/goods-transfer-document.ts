import ExcelJS from 'exceljs'
import { EXPORT_FIELDS, type ExportField, type ExportFormat } from '../shared/goods-transfer'

export type TransferCell = string | number
export interface ExportDocument {
  fields: ExportField[]
  rows: TransferCell[][]
  format: ExportFormat
  title: string
  cardTitles?: string[]
}

const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!
)
export const fieldDefinition = (key: ExportField) => EXPORT_FIELDS.find((field) => field.key === key)!
export const isImageField = (key: ExportField) => 'image' in fieldDefinition(key)
const isDateField = (key: ExportField) => key === 'createdAt' || key === 'updatedAt'
const numberFormat = (key: ExportField) => key === 'stock' || key === 'colorCount' ? '0' : '0.00'
const pad = (value: number) => String(value).padStart(2, '0')
const workbookPalette = {
  header: 'EDF1F5', text: '334155', line: 'E2E8F0', headerLine: 'CBD5E1', stripe: 'F8FAFC', white: 'FFFFFF'
}

function columnWidth(field: ExportField): number {
  if (isImageField(field)) return 18
  if (isDateField(field)) return 26
  if (field === 'name') return 32
  if (field === 'articleNumber' || field === 'code') return 24
  return 22
}

function cellAlignment(field: ExportField, value: TransferCell): 'left' | 'center' | 'right' {
  if (isDateField(field) || isImageField(field)) return 'center'
  return typeof value === 'number' ? 'right' : 'left'
}

function localDateParts(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate()),
    pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())]
}

export function exportFileBaseName(title: string, now = new Date()): string {
  const [year, month, day, hour, minute] = localDateParts(now)
  return `${title}-${year}-${month}-${day}_${hour}-${minute}`
}

function displayCell(value: TransferCell, field: ExportField): string {
  if (value === '') return '—'
  if (isDateField(field)) {
    const [year, month, day, hour, minute, second] = localDateParts(new Date(value))
    return `${year}/${month}/${day} ${hour}:${minute}:${second}`
  }
  return typeof value === 'number' ? value.toFixed(numberFormat(field) === '0' ? 0 : 2) : value
}

function workbookCell(value: TransferCell, field: ExportField): ExcelJS.CellValue {
  if (isImageField(field)) return ''
  if (!isDateField(field) || value === '') return value
  const date = new Date(value)
  // Excel dates have no timezone. Store local wall time so Excel matches the preview.
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(),
    date.getHours(), date.getMinutes(), date.getSeconds()))
}

function cardTitle(document: ExportDocument, row: TransferCell[], index: number): string {
  const title = document.cardTitles?.[index] ?? (['articleNumber', 'code', 'colorName'] as const)
    .map((field) => row[document.fields.indexOf(field)])
    .filter((value) => value !== undefined && String(value).trim() !== '')
    .join(' · ')
  return title || document.title
}

export function documentHtml(document: ExportDocument): string {
  const cell = (value: TransferCell, field: ExportField) => isImageField(field) && value
    ? `<img src="${escapeHtml(value)}" alt="${escapeHtml(fieldDefinition(field).label)}">`
    : escapeHtml(displayCell(value, field))
  const content = document.format === 'xlsx'
    ? `<table><thead><tr>${document.fields.map((field) => `<th>${escapeHtml(fieldDefinition(field).label)}</th>`).join('')}</tr></thead>
      <tbody>${document.rows.map((row) => `<tr>${row.map((value, index) => `<td style="text-align:${cellAlignment(document.fields[index], value)}">${cell(value, document.fields[index])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : `<main>${document.rows.map((row, index) => `<article><h2>${escapeHtml(cardTitle(document, row, index))}</h2><dl>${row.map((value, column) =>
      `<div><dt>${escapeHtml(fieldDefinition(document.fields[column]).label)}</dt><dd>${cell(value, document.fields[column])}</dd></div>`
    ).join('')}</dl></article>`).join('')}</main>`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>${escapeHtml(document.title)}</title><style>
    *{box-sizing:border-box}body{margin:0;padding:24px;background:#fff;color:#172c29;font:12px/1.5 -apple-system,BlinkMacSystemFont,'Microsoft YaHei','Noto Sans CJK SC',sans-serif}
    h1{font-size:22px;margin:0 0 6px}p{color:#60706b;margin:0 0 20px}table{border-collapse:collapse;min-width:100%;font-size:11pt;color:#${workbookPalette.text}}
    th,td{text-align:left;border:0;border-bottom:1px solid #${workbookPalette.line};padding:12px 16px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:120px;vertical-align:middle}
    th{background:#${workbookPalette.header};color:#${workbookPalette.text};border-bottom:2px solid #${workbookPalette.headerLine};text-align:center;vertical-align:middle;font-size:12pt}
    tbody tr:nth-child(even){background:#${workbookPalette.stripe}}table img{margin:auto}td{font-variant-numeric:tabular-nums}
    tr{break-inside:avoid}thead{display:table-header-group}img{display:block;max-width:100%;width:96px;height:80px;object-fit:contain}
    main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}article{border:1px solid #cddfd5;border-radius:9px;padding:18px;break-inside:avoid;align-self:start}
    h2{font-size:14px;margin:0 0 12px;color:#28684d;overflow-wrap:anywhere;white-space:pre-wrap}dl{margin:0}dl>div{display:grid;grid-template-columns:108px minmax(0,1fr);gap:10px;border-top:1px solid #edf1ef;padding:5px 0}
    dt{color:#66766f}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere} @page{size:A4;margin:12mm}
    @media print{body{padding:0}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
    </style></head><body><h1>${escapeHtml(document.title)}</h1><p>共 ${document.rows.length} 条记录</p>${content}</body></html>`
}

export async function documentWorkbook(document: ExportDocument): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = '货品管理'
  const sheet = workbook.addWorksheet('货品数据', {
    views: [{ state: 'frozen', ySplit: 1, showGridLines: false }],
    properties: { defaultRowHeight: 28 },
    pageSetup: { orientation: document.fields.length > 6 ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' }
  })
  sheet.columns = document.fields.map((key) => ({ header: fieldDefinition(key).label, key, width: columnWidth(key) }))
  sheet.getRow(1).height = 34
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { name: 'Arial', bold: true, size: 12, color: { argb: `FF${workbookPalette.text}` } }
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${workbookPalette.header}` } }
    cell.border = { bottom: { style: 'thin', color: { argb: `FF${workbookPalette.headerLine}` } } }
  })
  for (const [index, values] of document.rows.entries()) {
    const row = sheet.addRow(values.map((value, column) => workbookCell(value, document.fields[column])))
    row.height = 28
    for (const [column, value] of values.entries()) {
      const key = document.fields[column]
      const cell = row.getCell(column + 1)
      cell.font = { name: 'Arial', size: 11, color: { argb: `FF${workbookPalette.text}` } }
      cell.alignment = { horizontal: cellAlignment(key, value), vertical: 'middle', wrapText: true, indent: 1 }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${index % 2 ? workbookPalette.stripe : workbookPalette.white}` } }
      cell.border = { bottom: { style: 'hair', color: { argb: `FF${workbookPalette.line}` } } }
      if (typeof value === 'string' && !isImageField(key) && !isDateField(key)) {
        const lines = value.split('\n').reduce((count, line) => count + Math.max(1, Math.ceil(
          [...line].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 2 : 1), 0) / (columnWidth(key) - 3)
        )), 0)
        row.height = Math.max(row.height, lines * 16 + 12)
      }
      if (isImageField(key) && typeof value === 'string' && value.startsWith('data:image/png;base64,')) {
        const imageId = workbook.addImage({ base64: value, extension: 'png' })
        sheet.addImage(imageId, { tl: { col: column + 0.1, row: index + 1.1 }, ext: { width: 96, height: 80 } })
        row.height = Math.max(row.height, 72)
      } else if (isDateField(key) && value !== '') {
        cell.numFmt = 'yyyy/mm/dd hh:mm:ss'
      } else if (typeof value === 'number') {
        cell.numFmt = numberFormat(key)
      }
    }
  }
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: document.fields.length } }
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
