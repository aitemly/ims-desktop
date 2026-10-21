import type { Color, Goods } from './goods'
import type { PdfExportOptions } from './pdf-export'

export type ExportDimension = 'goods' | 'color'
export type ExportFormat = 'xlsx' | 'pdf'

export const EXPORT_FIELDS = [
  { key: 'articleNumber', label: '货号', dimension: 'goods' },
  { key: 'name', label: '货品名称', dimension: 'goods' },
  { key: 'imageUrl', label: '货品主图', dimension: 'goods', image: true },
  { key: 'unitPrice', label: '货品单价（元）', dimension: 'goods' },
  { key: 'cartonSize', label: '货品箱规（cm）', dimension: 'goods' },
  { key: 'volume', label: '货品体积（cm³）', dimension: 'goods' },
  { key: 'weight', label: '货品重量（g）', dimension: 'goods' },
  { key: 'stock', label: '货品总库存', dimension: 'goods' },
  { key: 'colorCount', label: '颜色数量', dimension: 'goods' },
  { key: 'createdAt', label: '创建时间', dimension: 'goods' },
  { key: 'updatedAt', label: '更新时间', dimension: 'goods' },
  { key: 'code', label: '颜色编码', dimension: 'color' },
  { key: 'colorName', label: '颜色名称', dimension: 'color' },
  { key: 'colorHex', label: '颜色色值', dimension: 'color' },
  { key: 'colorImageUrl', label: '颜色缩略图', dimension: 'color', image: true },
  { key: 'colorStock', label: '颜色库存', dimension: 'color' },
  { key: 'colorUnitPrice', label: '颜色单价（元）', dimension: 'color' },
  { key: 'colorCartonSize', label: '颜色箱规（cm）', dimension: 'color' },
  { key: 'colorVolume', label: '颜色体积（cm³）', dimension: 'color' },
  { key: 'colorWeight', label: '颜色重量（g）', dimension: 'color' }
] as const

export type ExportField = typeof EXPORT_FIELDS[number]['key']
export function isMeasurementField(key: string): boolean {
  return key === 'volume' || key === 'weight' || key === 'colorVolume' || key === 'colorWeight'
}
export interface ExportRequest {
  goodsIds: number[]
  dimension: ExportDimension
  format: ExportFormat
  fields: ExportField[]
}
export type TransferResult<T> = { ok: true; value: T } | { ok: false; message: string }
export interface ExportPreview {
  token: string
  html: string
  goodsCount: number
  rowCount: number
}
export interface ImportIssue { row: number; message: string }
export type ImportField = typeof IMPORT_FIELDS[number]['key']
export interface ImportChange { field: ImportField; before: string | number | null; after: string | number }
export interface ImportRow {
  row: number
  action: 'create-goods' | 'create-color' | 'update' | 'unchanged' | 'invalid'
  values: (string | number)[]
  changes: ImportChange[]
}
export interface ImportSummary {
  createdGoodsCount: number
  updatedGoodsCount: number
  createdColorCount: number
  updatedColorCount: number
  unchangedRowCount: number
}
export interface ImportResult extends ImportSummary { goodsCount: number; colorCount: number }
export function importSummaryText(summary: ImportSummary): string {
  return `新增 ${summary.createdGoodsCount} 件货品、${summary.createdColorCount} 种颜色 · 更新 ${summary.updatedGoodsCount} 件货品、${summary.updatedColorCount} 种颜色 · 跳过 ${summary.unchangedRowCount} 行未变化数据`
}
export interface ImportPreview {
  token: string | null
  fileName: string
  goodsCount: number
  colorCount: number
  rows: ImportRow[]
  summary: ImportSummary
  issues: ImportIssue[]
}
export interface GoodsTransferBridge {
  prepareExport(request: ExportRequest): Promise<TransferResult<ExportPreview>>
  saveExport(token: string, pdfOptions?: PdfExportOptions): Promise<TransferResult<{ canceled: boolean; filePath?: string }>>
  importTemplate(): Promise<TransferResult<{ canceled: boolean; filePath?: string }>>
  previewImport(): Promise<TransferResult<ImportPreview | null>>
  confirmImport(token: string): Promise<TransferResult<ImportResult>>
}
export const TRANSFER_CHANNELS = {
  prepareExport: 'goods-transfer:prepare-export',
  saveExport: 'goods-transfer:save-export',
  importTemplate: 'goods-transfer:import-template',
  previewImport: 'goods-transfer:preview-import',
  confirmImport: 'goods-transfer:confirm-import'
} as const

export function exportValue(goods: Goods, color: Color | undefined, field: ExportField): string | number {
  switch (field) {
    case 'colorCount': return goods.colors.length
    case 'code': return color?.code ?? ''
    case 'colorName': return color?.colorName ?? ''
    case 'colorHex': return color?.colorHex ?? ''
    case 'colorImageUrl': return color?.imageUrl ?? ''
    case 'colorStock': return color?.stock ?? 0
    case 'colorUnitPrice': return color?.unitPrice ?? 0
    case 'colorCartonSize': return color?.cartonSize ?? ''
    case 'colorVolume': return color?.volume ?? 0
    case 'colorWeight': return color?.weight ?? 0
    default: return goods[field] ?? ''
  }
}

export const IMPORT_FIELDS = EXPORT_FIELDS.filter((field) =>
  !['stock', 'colorCount', 'createdAt', 'updatedAt'].includes(field.key)
)
export const IMPORT_WRITABLE_FIELDS = IMPORT_FIELDS.filter((field) => field.key !== 'volume' && field.key !== 'colorVolume')

export const IMPORT_IMAGE_MAX_TOTAL_BYTES = 80 * 1024 * 1024
export function isImportImageField(key: string): boolean {
  return key === 'imageUrl' || key === 'colorImageUrl'
}
