export interface PdfExportOptions {
  companyName: string
  watermarkEnabled: boolean
  watermarkText: string
}

export const DEFAULT_PDF_OPTIONS: PdfExportOptions = {
  companyName: '遠成箱包', watermarkEnabled: true, watermarkText: '遠成箱包'
}

export function normalizePdfOptions(value: unknown): PdfExportOptions {
  if (value === undefined) return { ...DEFAULT_PDF_OPTIONS }
  if (!value || typeof value !== 'object') throw new Error('PDF 设置无效')
  const options = value as Partial<PdfExportOptions>
  if (typeof options.companyName !== 'string' || !options.companyName.trim() || options.companyName.trim().length > 60) {
    throw new Error('公司名称须为 1–60 个字符')
  }
  if (typeof options.watermarkEnabled !== 'boolean' || typeof options.watermarkText !== 'string' ||
    options.watermarkText.trim().length > 80 || options.watermarkEnabled && !options.watermarkText.trim()) {
    throw new Error('水印文字须为 1–80 个字符')
  }
  return { companyName: options.companyName.trim(), watermarkEnabled: options.watermarkEnabled, watermarkText: options.watermarkText.trim() }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)

// Named slots let the renderer update presentation without changing the frozen export data.
export function decoratePdfHtml(html: string, options: PdfExportOptions, exportedAt?: string): string {
  const replaceSlot = (source: string, name: string, content: string) => source.replace(
    new RegExp(`(<!--pdf-${name}-start-->)[\\s\\S]*?(<!--pdf-${name}-end-->)`),
    (_match, start: string, end: string) => `${start}${content}${end}`
  )
  let result = replaceSlot(html, 'company', escapeHtml(options.companyName.trim()))
  result = replaceSlot(result, 'watermark', options.watermarkEnabled
    ? `<div class="pdf-watermark" aria-hidden="true"><span>${escapeHtml(options.watermarkText.trim())}</span></div>` : '')
  if (exportedAt !== undefined) result = replaceSlot(result, 'time', escapeHtml(exportedAt))
  return result
}

export function pdfExportTime(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
