import { BrowserWindow, dialog, nativeImage, net, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { GoodsInput } from '../shared/goods'
import {
  EXPORT_FIELDS, TRANSFER_CHANNELS, exportValue,
  type ExportRequest, type TransferResult
} from '../shared/goods-transfer'
import { getDatabase } from './database'
import { protectedHandle } from './auth-guard'
import { importGoodsBatch, listGoods } from './goods'
import { importTemplateWorkbook, parseImport } from './goods-import'
import { documentHtml, documentWorkbook, exportFileBaseName, isImageField, type ExportDocument } from './goods-transfer-document'
import { decoratePdfHtml, normalizePdfOptions, pdfExportTime, type PdfExportOptions } from '../shared/pdf-export'

type Snapshot = { owner: number; expires: number } & (
  | { kind: 'export'; document: ExportDocument; html: string }
  | { kind: 'import'; inputs: GoodsInput[]; baseline: string }
)
const snapshots = new Map<string, Snapshot>()
const pendingImports = new Set<string>()

function remember(owner: number, value: Omit<Extract<Snapshot, { kind: 'export' }>, 'owner' | 'expires'> | Omit<Extract<Snapshot, { kind: 'import' }>, 'owner' | 'expires'>): string {
  for (const [token, snapshot] of snapshots) {
    if (snapshot.expires < Date.now() || snapshot.owner === owner && snapshot.kind === value.kind) snapshots.delete(token)
  }
  const token = randomUUID()
  snapshots.set(token, { ...value, owner, expires: Date.now() + 15 * 60 * 1000 })
  // Image batches hold binary data; release expired snapshots even if no new preview is opened.
  setTimeout(() => snapshots.delete(token), 15 * 60 * 1000).unref()
  return token
}

function recall(token: unknown, owner: number, kind: Snapshot['kind']): Snapshot {
  const snapshot = typeof token === 'string' ? snapshots.get(token) : undefined
  if (!snapshot || snapshot.owner !== owner || snapshot.kind !== kind || snapshot.expires < Date.now()) {
    throw new Error('预览已失效，请返回重新预览')
  }
  return snapshot
}

async function result<T>(work: () => T | Promise<T>): Promise<TransferResult<T>> {
  try { return { ok: true, value: await work() } } catch (error) {
    console.error('Goods transfer failed:', error)
    return { ok: false, message: error instanceof Error ? error.message : '操作失败，请重试' }
  }
}

function normalizeRequest(value: ExportRequest): ExportRequest {
  if (!value || !['goods', 'color'].includes(value.dimension) || !['xlsx', 'pdf'].includes(value.format)) throw new Error('导出设置无效')
  if (!Array.isArray(value.goodsIds) || value.goodsIds.length === 0 || value.goodsIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error('请至少选择一件货品')
  if (!Array.isArray(value.fields) || value.fields.length === 0 || new Set(value.fields).size !== value.fields.length || value.fields.some((key) =>
    !EXPORT_FIELDS.some((field) => field.key === key && (value.dimension === 'color' || field.dimension === 'goods'))
  )) throw new Error('请选择有效的导出字段')
  return { ...value, goodsIds: [...new Set(value.goodsIds)] }
}

async function imageData(url: string, decode: (url: string) => Promise<string>): Promise<string> {
  if (!/^ims-image:\/\/local\/[0-9a-f-]{36}\.(png|jpg|jpeg|webp|gif)$/.test(url)) return ''
  try {
    const response = await net.fetch(url)
    if (!response.ok) return ''
    const bytes = Buffer.from(await response.arrayBuffer())
    const image = nativeImage.createFromBuffer(bytes)
    // NativeImage only guarantees PNG/JPEG across platforms; Chromium also decodes the accepted GIF/WebP uploads.
    if (image.isEmpty()) return await decode(`data:image/${url.endsWith('.gif') ? 'gif' : url.endsWith('.webp') ? 'webp' : 'png'};base64,${bytes.toString('base64')}`)
    // Embed a bounded thumbnail: generated files stay portable and do not reference local paths.
    const size = image.getSize()
    const thumbnail = size.width >= size.height ? image.resize({ width: Math.min(size.width, 320) }) : image.resize({ height: Math.min(size.height, 320) })
    return `data:image/png;base64,${thumbnail.toPNG().toString('base64')}`
  } catch { return '' }
}

export async function prepareExportDocument(value: ExportRequest): Promise<{ document: ExportDocument; html: string; goodsCount: number }> {
  const request = normalizeRequest(value)
  const byId = new Map(listGoods(getDatabase()).map((goods) => [goods.id, goods]))
  const goods = request.goodsIds.map((id) => {
    const item = byId.get(id)
    if (!item) throw new Error('所选货品已被删除，请关闭弹窗后重新选择')
    return item
  })
  const records = goods.flatMap((item) => (request.dimension === 'color' ? item.colors : [undefined])
    .map((color) => ({ item, color })))
  const rows = records.map(({ item, color }) => request.fields.map((field) => exportValue(item, color, field)))
  const images = new Map<string, string>()
  let decoder: BrowserWindow | null = null
  async function decode(url: string): Promise<string> {
    if (!decoder) {
      decoder = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
      decoder.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      await decoder.loadURL('about:blank')
    }
    return decoder.webContents.executeJavaScript(`(async () => {
      const image = new Image(); image.src = ${JSON.stringify(url)}; await image.decode();
      const ratio = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    })()`)
  }
  try {
    for (const row of rows) {
      for (const [column, value] of row.entries()) {
        if (isImageField(request.fields[column]) && typeof value === 'string' && value) {
          if (!images.has(value)) images.set(value, await imageData(value, decode))
          row[column] = images.get(value)!
        }
      }
    }
  } finally { (decoder as BrowserWindow | null)?.destroy() }
  if (rows.length === 0) throw new Error('所选货品没有可导出的颜色记录')
  const document: ExportDocument = {
    fields: request.fields, rows, format: request.format,
    cardTitles: request.format === 'pdf' ? records.map(({ item, color }) =>
      [item.articleNumber, color?.code, color?.colorName].filter((value) => value?.trim()).join(' · ')
    ) : undefined,
    title: request.dimension === 'goods' ? '货品资料' : '颜色明细',
    exportedAt: request.format === 'pdf' ? pdfExportTime() : undefined
  }
  return { document, html: documentHtml(document), goodsCount: goods.length }
}

export async function printDocumentPdf(html: string): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), 'ims-goods-pdf-'))
  let window: BrowserWindow | undefined
  try {
    // Embedded images can push a data URL beyond Chromium's navigation URL limit.
    // Keep the preview HTML intact and load it from a private, short-lived file instead.
    const htmlPath = join(directory, 'document.html')
    await writeFile(htmlPath, html, { encoding: 'utf8', mode: 0o600 })
    window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    await window.loadFile(htmlPath)
    await window.webContents.executeJavaScript(`Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode().catch(() => {}))]).then(() => undefined)`)
    const templates = await window.webContents.executeJavaScript(`({
      header: document.querySelector('.pdf-header')?.outerHTML,
      footer: document.querySelector('.pdf-footer')?.outerHTML
    })`) as { header?: string; footer?: string }
    return Buffer.from(await window.webContents.printToPDF({
      printBackground: true, pageSize: 'A4', preferCSSPageSize: true,
      displayHeaderFooter: !!templates.header,
      headerTemplate: templates.header ?? '',
      footerTemplate: '<style>.pdf-preview-only{display:none}</style>' + (templates.footer ?? ''),
      margins: { top: 22 / 25.4, bottom: 20 / 25.4, left: 12 / 25.4, right: 12 / 25.4 }
    }))
  } finally {
    try { if (window && !window.isDestroyed()) window.destroy() } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}

async function saveFile(event: IpcMainInvokeEvent, name: string, extension: 'xlsx' | 'pdf', bytes: () => Promise<Buffer>) {
  const parent = BrowserWindow.fromWebContents(event.sender)
  if (!parent) throw new Error('应用窗口已关闭')
  const choice = await dialog.showSaveDialog(parent, {
    title: '保存文件', defaultPath: `${name}.${extension}`,
    filters: [{ name: extension === 'xlsx' ? 'Excel 工作簿' : 'PDF 文档', extensions: [extension] }]
  })
  if (choice.canceled || !choice.filePath) return { canceled: true }
  await writeFile(choice.filePath, await bytes())
  return { canceled: false, filePath: choice.filePath }
}

export function registerGoodsTransferHandlers(): void {
  protectedHandle(TRANSFER_CHANNELS.prepareExport, (event, request: ExportRequest) => result(async () => {
    const prepared = await prepareExportDocument(request)
    const token = remember(event.sender.id, { kind: 'export', document: prepared.document, html: prepared.html })
    return { token, html: prepared.html, goodsCount: prepared.goodsCount, rowCount: prepared.document.rows.length }
  }))
  protectedHandle(TRANSFER_CHANNELS.saveExport, (event, token: string, pdfOptions?: PdfExportOptions) => result(async () => {
    const snapshot = recall(token, event.sender.id, 'export')
    if (snapshot.kind !== 'export') throw new Error('预览类型无效')
    const options = snapshot.document.format === 'pdf' ? normalizePdfOptions(pdfOptions) : undefined
    const saved = await saveFile(event, exportFileBaseName(snapshot.document.title), snapshot.document.format,
      () => snapshot.document.format === 'xlsx' ? documentWorkbook(snapshot.document)
        : printDocumentPdf(decoratePdfHtml(snapshot.html, options!, pdfExportTime())))
    if (!saved.canceled) snapshots.delete(token)
    return saved
  }))
  protectedHandle(TRANSFER_CHANNELS.importTemplate, (event) => result(() => saveFile(event, '货品导入模板', 'xlsx', importTemplateWorkbook)))
  protectedHandle(TRANSFER_CHANNELS.previewImport, (event) => result(async () => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) throw new Error('应用窗口已关闭')
    const choice = await dialog.showOpenDialog(parent, { title: '选择货品 Excel 文件', properties: ['openFile'], filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }] })
    if (choice.canceled || !choice.filePaths[0]) return null
    const path = choice.filePaths[0]
    if ((await stat(path)).size > 20 * 1024 * 1024) throw new Error('Excel 文件不能超过 20 MB')
    const parsed = await parseImport(await readFile(path))
    const token = parsed.preview.issues.length === 0 ? remember(event.sender.id, { kind: 'import', inputs: parsed.inputs, baseline: parsed.baseline }) : null
    return { ...parsed.preview, fileName: basename(path), token }
  }))
  protectedHandle(TRANSFER_CHANNELS.confirmImport, (event, token: string) => result(async () => {
    const snapshot = recall(token, event.sender.id, 'import')
    if (snapshot.kind !== 'import' || pendingImports.has(token)) throw new Error('该批次正在导入或已完成，请重新预览')
    pendingImports.add(token)
    try {
      const imported = await importGoodsBatch(snapshot.inputs, snapshot.baseline)
      snapshots.delete(token)
      return imported
    } finally { pendingImports.delete(token) }
  }))
}
