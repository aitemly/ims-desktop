import ExcelJS from 'exceljs'
import { MEASUREMENT_DECIMALS } from '../shared/goods'
import { EXPORT_FIELDS, isMeasurementField, type ExportField, type ExportFormat } from '../shared/goods-transfer'
import { decoratePdfHtml, DEFAULT_PDF_OPTIONS, pdfExportTime, type PdfExportOptions } from '../shared/pdf-export'

export type TransferCell = string | number
export interface ExportDocument {
  fields: ExportField[]
  rows: TransferCell[][]
  format: ExportFormat
  title: string
  cardTitles?: string[]
  pdfOptions?: PdfExportOptions
  exportedAt?: string
}

const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!
)
export const fieldDefinition = (key: ExportField) => EXPORT_FIELDS.find((field) => field.key === key)!
export const isImageField = (key: ExportField) => 'image' in fieldDefinition(key)
const isDateField = (key: ExportField) => key === 'createdAt' || key === 'updatedAt'
const decimalPlaces = (key: ExportField) => ['stock', 'colorCount', 'capacity', 'cartonCount'].includes(key) ? 0 : isMeasurementField(key) ? MEASUREMENT_DECIMALS : 2
const numberFormat = (key: ExportField) => isMeasurementField(key) ? `0.${'#'.repeat(MEASUREMENT_DECIMALS)}` : decimalPlaces(key) === 0 ? '0' : `0.${'0'.repeat(decimalPlaces(key))}`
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
  if (typeof value !== 'number') return value
  return isMeasurementField(field) ? String(Number(value.toFixed(MEASUREMENT_DECIMALS))) : value.toFixed(decimalPlaces(field))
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

function pdfValue(value: TransferCell, field: ExportField): string {
  const text = escapeHtml(displayCell(value, field))
  if (field === 'colorHex' && typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)) {
    return `<span class="card-color-value"><span class="card-color-chip" style="background-color:${value}" aria-hidden="true"></span><span>${text}</span></span>`
  }
  return text
}

function pdfCard(document: ExportDocument, row: TransferCell[], index: number): string {
  const fields = document.fields.map((field, column) => ({ field, value: row[column] }))
  const images = (['imageUrl', 'colorImageUrl'] as const).flatMap((field) => {
    const value = row[document.fields.indexOf(field)]
    return typeof value === 'string' && value ? [{ field, value }] : []
  })
  const media = images.length ? `<section class="card-media${images.length === 2 ? ' paired' : ''}">${images.map(({ field, value }) =>
    `<figure class="card-image ${field === 'imageUrl' ? 'main-image' : 'color-image'}"><div class="card-image-frame"><img src="${escapeHtml(value)}" alt="${escapeHtml(fieldDefinition(field).label)}"></div><figcaption>${escapeHtml(fieldDefinition(field).label)}</figcaption></figure>`
  ).join('')}</section>` : ''
  const missingImages = fields.filter(({ field, value }) => isImageField(field) && !value)
  const missing = missingImages.length ? `<div class="card-missing-images">${missingImages.map(({ field }) =>
    `<span>${escapeHtml(fieldDefinition(field).label)}：暂无图片</span>`
  ).join('')}</div>` : ''
  const details = fields.filter(({ field }) => !isImageField(field))
  return `<article class="pdf-card"><header><h2>${escapeHtml(cardTitle(document, row, index))}</h2></header>${media}${missing}${details.length ?
    `<dl class="card-details">${details.map(({ field, value }) => `<div${field === 'articleNumber' || field === 'code' || field === 'name' || isDateField(field) ? ' class="wide"' : ''}><dt>${escapeHtml(fieldDefinition(field).label)}</dt><dd>${pdfValue(value, field)}</dd></div>`).join('')}</dl>` : ''}</article>`
}

export function documentHtml(document: ExportDocument): string {
  const cell = (value: TransferCell, field: ExportField) => isImageField(field) && value
    ? `<img src="${escapeHtml(value)}" alt="${escapeHtml(fieldDefinition(field).label)}">`
    : escapeHtml(displayCell(value, field))
  const content = document.format === 'xlsx'
    ? `<table><thead><tr>${document.fields.map((field) => `<th>${escapeHtml(fieldDefinition(field).label)}</th>`).join('')}</tr></thead>
      <tbody>${document.rows.map((row) => `<tr>${row.map((value, index) => `<td style="text-align:${cellAlignment(document.fields[index], value)}">${cell(value, document.fields[index])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : `<main class="pdf-cards">${Array.from({ length: Math.ceil(document.rows.length / 2) }, (_, index) =>
      `<div class="pdf-card-row">${document.rows.slice(index * 2, index * 2 + 2).map((row, column) => pdfCard(document, row, index * 2 + column)).join('')}</div>`
    ).join('')}</main>`
  const chromeStyle = "width:100%;padding:0 12mm;font:10px/1.5 -apple-system,BlinkMacSystemFont,'Microsoft YaHei','Noto Sans CJK SC',sans-serif;color:#64748b;"
  const header = `<div class="pdf-header" style="${chromeStyle}"><div style="display:flex;align-items:center;justify-content:space-between;gap:20px;border-bottom:1px solid #dce2e9;padding-bottom:8px"><span style="font-size:12px;font-weight:600;color:#334155;overflow-wrap:anywhere;max-width:75%"><!--pdf-company-start--><!--pdf-company-end--></span><span style="white-space:nowrap">${escapeHtml(document.title)}</span></div></div>`
  const footer = `<div class="pdf-footer" style="${chromeStyle}"><div style="display:flex;justify-content:space-between;gap:16px;border-top:1px solid #dce2e9;padding-top:8px"><span>导出时间：<!--pdf-time-start--><!--pdf-time-end--></span><span class="pdf-page-count">第 <span class="pageNumber"></span> 页 / 共 <span class="totalPages"></span> 页</span><span class="pdf-preview-only">页码在导出时自动生成</span></div></div>`
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>${escapeHtml(document.title)}</title><style>
    *{box-sizing:border-box}body{margin:0;padding:24px;background:#fff;color:#172c29;font:12px/1.5 -apple-system,BlinkMacSystemFont,'Microsoft YaHei','Noto Sans CJK SC',sans-serif}
    h1{font-size:22px;margin:0 0 6px}p{color:#60706b;margin:0 0 20px}table{border-collapse:collapse;min-width:100%;font-size:11pt;color:#${workbookPalette.text}}
    th,td{text-align:left;border:0;border-bottom:1px solid #${workbookPalette.line};padding:12px 16px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:120px;vertical-align:middle}
    th{background:#${workbookPalette.header};color:#${workbookPalette.text};border-bottom:2px solid #${workbookPalette.headerLine};text-align:center;vertical-align:middle;font-size:12pt}
    tbody tr:nth-child(even){background:#${workbookPalette.stripe}}table img{margin:auto}td{font-variant-numeric:tabular-nums}
    tr{break-inside:avoid}thead{display:table-header-group}img{display:block;max-width:100%;width:96px;height:80px;object-fit:contain}
    .pdf-document{color:#334155}.pdf-document>p{color:#64748b}
    .pdf-document>.pdf-header,.pdf-document>.pdf-footer{padding:0!important}.pdf-document>.pdf-header{margin-bottom:24px}.pdf-document>.pdf-footer{margin-top:24px}
    .pdf-page-count{white-space:nowrap}.pdf-preview-only{white-space:nowrap}
    .pdf-watermark{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:10;overflow:hidden}
    .pdf-watermark span{display:block;width:80%;text-align:center;transform:rotate(-30deg);font-size:52px;line-height:1.5;font-weight:500;color:#64748b;opacity:.09;overflow-wrap:anywhere;white-space:pre-wrap}
    .pdf-card-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start;margin-bottom:16px;break-inside:avoid;page-break-inside:avoid}
    .pdf-card{min-width:0;border:1px solid #dce2e9;border-radius:8px;padding:16px;background:#fff;break-inside:avoid;page-break-inside:avoid}
    .pdf-card header{margin-bottom:12px}.pdf-card h2{font-size:13px;line-height:1.6;margin:0;color:#334155;overflow-wrap:anywhere;white-space:pre-wrap}
    .card-media{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin:0 0 12px}.card-media.paired{grid-template-columns:minmax(0,3fr) minmax(0,2fr)}
    .card-image{min-width:0;margin:0}.card-image-frame{height:176px;padding:8px;border:1px solid #e2e8f0;border-radius:6px;background:#f8fafc;display:flex;align-items:center;justify-content:center;overflow:hidden}
    .card-media.paired .card-image-frame{height:152px}.card-media:not(.paired) .color-image .card-image-frame{height:136px}
    .card-image-frame img{width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain}
    .card-image figcaption{margin-top:5px;font-size:10px;line-height:1.5;color:#64748b;text-align:center}
    .card-missing-images{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:10px;color:#94a3b8;margin-bottom:10px}
    .card-details{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:16px;margin:0}
    .card-details>div{min-width:0;border-top:1px solid #edf0f4;padding:7px 0}.card-details dt{font-size:10px;line-height:1.5;color:#64748b}
    .card-details dd{font-size:12px;line-height:1.6;font-weight:500;margin:2px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    .card-details .wide{grid-column:1/-1;display:grid;grid-template-columns:100px minmax(0,1fr);column-gap:10px;align-items:baseline}.card-details .wide dd{margin:0}
    .card-color-value{display:inline-flex;align-items:center;gap:6px;vertical-align:middle;white-space:nowrap}
    .card-color-chip{display:inline-block;flex-shrink:0;width:16px;height:16px;border:1px solid #cbd5e1;border-radius:3px}
    @media screen{.pdf-page-count{display:none}}
    @media screen and (max-width:600px){.pdf-card-row{grid-template-columns:minmax(0,1fr)}} @page{size:A4;margin:22mm 12mm 20mm}
    @media print{body{padding:0}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .pdf-document>.pdf-header,.pdf-document>.pdf-footer{display:none}.pdf-preview-only{display:none}
    .pdf-card-row{display:flex;align-items:flex-start}.pdf-card{flex:0 0 calc((100% - 16px)/2);width:calc((100% - 16px)/2)}}
    </style></head><body${document.format === 'pdf' ? ' class="pdf-document"' : ''}>${document.format === 'pdf' ? header + '<!--pdf-watermark-start--><!--pdf-watermark-end-->' : ''}<h1>${escapeHtml(document.title)}</h1><p>共 ${document.rows.length} 条记录</p>${content}${document.format === 'pdf' ? footer : ''}</body></html>`
  return document.format === 'pdf' ? decoratePdfHtml(html, document.pdfOptions ?? DEFAULT_PDF_OPTIONS, document.exportedAt ?? pdfExportTime()) : html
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
