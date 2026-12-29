import { BrowserWindow, dialog, nativeImage, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { DataSource } from '../shared/data-source'
import type { Color, Goods, GoodsInput } from '../shared/goods'
import { TRANSFER_CHANNELS } from './ipc/channels'
import { EXPORT_FIELDS, exportValue, type ExportRequest, type TransferResult } from '../shared/goods-transfer'
import { importTemplateWorkbook, type GoodsImportParseResult } from '@ims/local-service'
import { protectedHandle } from './auth-guard'
import { createImportImageInspector } from './goods-import-images'
import { documentHtml, documentWorkbook, exportFileBaseName, isImageField, type ExportDocument } from './goods-transfer-document'
import { decoratePdfHtml, normalizePdfOptions, pdfExportTime, type PdfExportOptions } from '../shared/pdf-export'
import { DataSourceError } from './data-source/errors'
import type { DataSourceManager, GoodsImportTransfer } from './data-source/manager'
import { getDefaultLocalService } from './local-service-host'

export interface ExportImageData {
  readonly bytes: Uint8Array
  readonly contentType: string
}
export type ExportImageLoader = (url: string) => Promise<ExportImageData | null>

type Snapshot = { owner: number; expires: number; generation: number; source: DataSource } & (
  | { kind: 'export'; document: ExportDocument; html: string }
  | { kind: 'import'; inputs: GoodsInput[]; baseline: string; previewHandle?: string }
)
const snapshots = new Map<string, Snapshot>()
const pendingImports = new Set<string>()

function remember(
  owner: number,
  generation: number,
  source: DataSource,
  value: Omit<Extract<Snapshot, { kind: 'export' }>, 'owner' | 'expires' | 'generation' | 'source'> | Omit<Extract<Snapshot, { kind: 'import' }>, 'owner' | 'expires' | 'generation' | 'source'>
): string {
  for (const [token, snapshot] of snapshots) {
    if (snapshot.expires < Date.now() || snapshot.owner === owner && snapshot.kind === value.kind) snapshots.delete(token)
  }
  const token = randomUUID()
  snapshots.set(token, { ...value, owner, generation, source, expires: Date.now() + 15 * 60 * 1000 })
  setTimeout(() => snapshots.delete(token), 15 * 60 * 1000).unref()
  return token
}

/** 预览令牌校验：绑定窗口、来源、generation 与有效期；切换或过期一律拒绝且清除旧令牌 */
function recall(token: unknown, owner: number, kind: Snapshot['kind'], generation: number, source: DataSource | null): Snapshot {
  const snapshot = typeof token === 'string' ? snapshots.get(token) : undefined
  if (!snapshot || snapshot.owner !== owner || snapshot.kind !== kind || snapshot.expires < Date.now()) {
    throw new Error('预览已失效，请返回重新预览')
  }
  if (source === null) {
    snapshots.delete(typeof token === 'string' ? token : '')
    throw new DataSourceError('DATA_SOURCE_UNSELECTED', '尚未选择数据源，无法使用预览令牌')
  }
  if (snapshot.generation !== generation || snapshot.source !== source) {
    snapshots.delete(typeof token === 'string' ? token : '')
    throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新生成预览')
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

async function imageData(url: string, decode: (url: string) => Promise<string>, loadImage: ExportImageLoader): Promise<string> {
  if (!/^ims-image:\/\/local\/[0-9a-f-]{36}\.(png|jpg|jpeg|webp|gif)$/.test(url) && !url.startsWith('ims-image://remote/')) return ''
  try {
    const loaded = await loadImage(url)
    if (!loaded || loaded.bytes.byteLength === 0) return ''
    const bytes = Buffer.from(loaded.bytes)
    const image = nativeImage.createFromBuffer(bytes)
    // NativeImage only guarantees PNG/JPEG across platforms; Chromium also decodes the accepted GIF/WebP uploads.
    if (image.isEmpty()) {
      const mime = loaded.contentType || (url.endsWith('.gif') ? 'image/gif' : url.endsWith('.webp') ? 'image/webp' : 'image/png')
      return await decode(`data:${mime};base64,${bytes.toString('base64')}`)
    }
    // Embed a bounded thumbnail: generated files stay portable and do not reference local paths.
    const size = image.getSize()
    const thumbnail = size.width >= size.height ? image.resize({ width: Math.min(size.width, 320) }) : image.resize({ height: Math.min(size.height, 320) })
    return `data:image/png;base64,${thumbnail.toPNG().toString('base64')}`
  } catch { return '' }
}

export interface PrepareExportOptions {
  /** 必须显式注入的活动源货品快照（不允许缺省读取本地库） */
  readonly goods: readonly Goods[]
  /** 必须显式注入的图片读取器（本地/远端适配器提供） */
  readonly loadImage: ExportImageLoader
}

export async function prepareExportDocument(value: ExportRequest, options: PrepareExportOptions): Promise<{ document: ExportDocument; html: string; goodsCount: number }> {
  const request = normalizeRequest(value)
  if (!options || !Array.isArray(options.goods)) throw new Error('导出必须显式注入活动源货品快照')
  if (typeof options.loadImage !== 'function') throw new Error('导出必须显式注入图片读取器')
  const sourceGoods = options.goods
  const byId = new Map(sourceGoods.map((goods) => [goods.id, goods]))
  const loadImage = options.loadImage
  const goods = request.goodsIds.map((id) => {
    const item = byId.get(id)
    if (!item) throw new Error('所选货品已被删除，请关闭弹窗后重新选择')
    return item
  })
  const records: Array<{ item: Goods; color: Color | undefined }> = goods.flatMap((item) => (request.dimension === 'color' ? item.colors : [undefined])
    .map((color: Color | undefined) => ({ item, color })))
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
          if (!images.has(value)) images.set(value, await imageData(value, decode, loadImage))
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

export function createLocalGoodsImportTransfer(options?: { inspectorFactory?: typeof createImportImageInspector }): GoodsImportTransfer {
  const service = getDefaultLocalService()
  service.initialize()
  return service.createImportTransfer({ inspectorFactory: options?.inspectorFactory ?? (() => createImportImageInspector()) })
}

export interface GoodsTransferHandlerOptions {
  /** 必须显式注入的统一调度器（不允许无 manager 的本地直连回退） */
  manager: DataSourceManager
  /** 必须显式注入的图片读取器（本地走 LocalService 受限字节接口，远端走受会话/generation 约束的图片解析器） */
  loadImage: ExportImageLoader
}

/**
 * 宿主导入导出通道：只负责鉴权、预览令牌、文件选择与受限读取、文件保存与 PDF 渲染。
 * 解析、归档限制、业务校验与事务确认全部通过 manager 路由到对应数据源实现。
 */
export function registerGoodsTransferHandlers(options: GoodsTransferHandlerOptions): void {
  const { manager, loadImage } = options
  if (!manager || typeof loadImage !== 'function') throw new Error('注册导入导出通道必须显式注入调度器与图片读取器')

  const activeNonNull = (): { active: DataSource; generation: number } => {
    const state = manager.getState()
    if (state.active === null) throw new DataSourceError('DATA_SOURCE_UNSELECTED', '尚未选择数据源，请先选择数据源后再操作')
    return { active: state.active, generation: state.generation }
  }

  protectedHandle(TRANSFER_CHANNELS.prepareExport, (event, request: ExportRequest) => result(async () => {
    const before = activeNonNull()
    const goods = await manager.list()
    const after = activeNonNull()
    if (after.generation !== before.generation || after.active !== before.active) {
      throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新生成导出预览')
    }
    const prepared = await prepareExportDocument(request, { goods, loadImage })
    const post = activeNonNull()
    if (post.generation !== before.generation || post.active !== before.active) {
      throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新生成导出预览')
    }
    const token = remember(event.sender.id, post.generation, post.active, { kind: 'export', document: prepared.document, html: prepared.html })
    return { token, html: prepared.html, goodsCount: prepared.goodsCount, rowCount: prepared.document.rows.length }
  }))

  protectedHandle(TRANSFER_CHANNELS.saveExport, (event, token: string, pdfOptions?: PdfExportOptions) => result(async () => {
    const state = activeNonNull()
    const snapshot = recall(token, event.sender.id, 'export', state.generation, state.active)
    if (snapshot.kind !== 'export') throw new Error('预览类型无效')
    const pdf = snapshot.document.format === 'pdf' ? normalizePdfOptions(pdfOptions) : undefined
    const saved = await saveFile(event, exportFileBaseName(snapshot.document.title), snapshot.document.format,
      () => snapshot.document.format === 'xlsx' ? documentWorkbook(snapshot.document)
        : printDocumentPdf(decoratePdfHtml(snapshot.html, pdf!, pdfExportTime())))
    if (!saved.canceled) snapshots.delete(token)
    return saved
  }))

  protectedHandle(TRANSFER_CHANNELS.importTemplate, (event) => result(() => saveFile(event, '货品导入模板', 'xlsx', importTemplateWorkbook)))

  protectedHandle(TRANSFER_CHANNELS.previewImport, (event) => result(async () => {
    const state = manager.getState()
    if (state.transitioning) throw new DataSourceError('DATA_SOURCE_BUSY', '正在切换数据源，请稍后重试')
    if (state.active === null) throw new DataSourceError('DATA_SOURCE_UNSELECTED', '尚未选择数据源，请先选择数据源后再导入')
    if (!manager.supportsImport()) throw new DataSourceError('REMOTE_IMPORT_UNAVAILABLE', '远端 Excel 导入尚未开放，不会读取或写入本地目录')
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) throw new Error('应用窗口已关闭')
    const choice = await dialog.showOpenDialog(parent, { title: '选择货品 Excel 文件', properties: ['openFile'], filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }] })
    if (choice.canceled || !choice.filePaths[0]) return null
    const filePath = choice.filePaths[0]
    if ((await stat(filePath)).size > 20 * 1024 * 1024) throw new Error('Excel 文件不能超过 20 MB')
    const bytes = await readFile(filePath)
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error('Excel 文件不能超过 20 MB')
    const parsed: GoodsImportParseResult = await manager.previewImport(bytes)
    const after = activeNonNull()
    if (after.generation !== state.generation || after.active !== state.active) {
      throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新生成导入预览')
    }
    const token = parsed.preview.issues.length === 0 ? remember(event.sender.id, after.generation, after.active, { kind: 'import', inputs: parsed.previewHandle ? [] : parsed.inputs, baseline: parsed.baseline, ...(parsed.previewHandle ? { previewHandle: parsed.previewHandle } : {}) }) : null
    return { ...parsed.preview, fileName: basename(filePath), token }
  }))

  protectedHandle(TRANSFER_CHANNELS.confirmImport, (event, token: string) => result(async () => {
    const state = activeNonNull()
    const snapshot = recall(token, event.sender.id, 'import', state.generation, state.active)
    if (snapshot.kind !== 'import' || pendingImports.has(token)) throw new Error('该批次正在导入或已完成，请重新预览')
    pendingImports.add(token)
    try {
      const imported = await manager.confirmImport(snapshot.previewHandle ? [] : snapshot.inputs, snapshot.baseline, snapshot.previewHandle)
      snapshots.delete(token)
      return imported
    } finally { pendingImports.delete(token) }
  }))
}
