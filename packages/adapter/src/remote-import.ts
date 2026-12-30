import { randomUUID } from 'node:crypto'
import {
  IMPORT_FIELDS, OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError,
  type GoodsImportSession, type GoodsInput, type ImportPreview, type ImportResult
} from '@ims/contracts'
import { parseImportWithInspector } from '@ims/excel-import'
import type { ImportImageInspector } from '@ims/contracts'
import { RemoteGoodsError } from './remote-goods.ts'
import type { RemoteRequester } from './http.ts'
import type { GoodsImportTransfer } from './router.ts'

export interface RemoteImportTransferOptions {
  readonly remoteService: {
    getState(): Promise<{ status: string }>
    getSessionContextKey(): string
    authenticatedClient(): RemoteRequester
  }
  readonly inspectorFactory?: () => ImportImageInspector
}

export function createRemoteImportTransfer(options: RemoteImportTransferOptions): GoodsImportTransfer {
  const { remoteService } = options
  const articleIndex = IMPORT_FIELDS.findIndex((field) => field.key === 'articleNumber')
  const codeIndex = IMPORT_FIELDS.findIndex((field) => field.key === 'code')

  async function withClient<T>(run: (client: RemoteRequester) => Promise<T>): Promise<T> {
    const key = remoteService.getSessionContextKey()
    const state = await remoteService.getState()
    if (state.status !== 'authenticated') {
      throw new RemoteGoodsError('UNAUTHENTICATED', '远端会话未登录，请先登录远端服务')
    }
    if (key !== remoteService.getSessionContextKey()) {
      throw new RemoteGoodsError('STALE_DATA_SOURCE', '远端会话或服务地址已变更，请重新操作')
    }
    try {
      const value = await run(remoteService.authenticatedClient())
      if (key !== remoteService.getSessionContextKey()) {
        throw new RemoteGoodsError('STALE_DATA_SOURCE', '远端会话或服务地址已变更，请重新操作')
      }
      return value
    } catch (error) {
      if (isOutcomeUnknownError(error)) {
        throw new RemoteGoodsError('OUTCOME_UNKNOWN', OUTCOME_UNKNOWN_MESSAGE, { cause: error })
      }
      throw error
    }
  }

  return {
    async previewImport(bytes: Uint8Array): Promise<GoodsImportSession> {
      return withClient(async (client) => {
        const current = await fetchAllGoods(client)
        const parsed = await parseImportWithInspector(bytes, options.inspectorFactory, current)
        if (parsed.preview.issues.length > 0 || parsed.inputs.length === 0) {
          return { previewHandle: randomUUID(), preview: parsed.preview }
        }

        const uploadedIds: string[] = []
        try {
          const items = await Promise.all(parsed.inputs.map(async (input) => ({
            ...input,
            unitPrice: decimalText(input.unitPrice, 2),
            weight: decimalText(input.weight, 4),
            image: await uploadImageChange(client, input.image, uploadedIds),
            colors: await Promise.all(input.colors.map(async (color) => ({
              ...color,
              unitPrice: decimalText(color.unitPrice, 2),
              weight: decimalText(color.weight, 4),
              image: await uploadImageChange(client, color.image, uploadedIds)
            })))
          })))
          const sourceRows: Record<string, Record<string, number>> = {}
          for (const row of parsed.preview.rows) {
            const article = String(row.values[articleIndex] ?? '')
            const code = String(row.values[codeIndex] ?? '')
            sourceRows[article] ??= {}
            sourceRows[article][code] = row.row
          }

          const response = await client.request<Record<string, unknown>>({
            method: 'POST', path: '/api/v1/imports/preview', body: { fileName: 'goods.xlsx', items, sourceRows }, timeoutMs: 120_000
          })
          if (!response.ok) throw apiError(response.error.code, response.error.message, response.status, response.error.requestId)
          const value = response.value
          const previewId = typeof value.previewId === 'string' ? value.previewId : null
          if (!Array.isArray(value.rows) || !value.summary || typeof value.summary !== 'object' || !Array.isArray(value.issues)) {
            throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '远端导入预览结构不正确')
          }
          const preview: Omit<ImportPreview, 'token' | 'fileName'> = {
            rows: value.rows as ImportPreview['rows'],
            summary: value.summary as ImportPreview['summary'],
            issues: value.issues as ImportPreview['issues'],
            goodsCount: typeof value.goodsCount === 'number' ? value.goodsCount : 0,
            colorCount: typeof value.colorCount === 'number' ? value.colorCount : 0
          }
          if (!previewId) {
            await cleanupUploaded(client, uploadedIds)
          }
          return { previewHandle: previewId ?? randomUUID(), preview }
        } catch (error) {
          await cleanupUploaded(client, uploadedIds)
          throw error
        }
      })
    },

    async confirmImport(previewHandle: string): Promise<ImportResult> {
      return withClient(async (client) => {
        const response = await client.request<ImportResult>({
          method: 'POST', path: `/api/v1/imports/${encodeURIComponent(previewHandle)}/confirm`, body: {}, timeoutMs: 120_000
        })
        if (!response.ok) throw apiError(response.error.code, response.error.message, response.status, response.error.requestId)
        const value = response.value
        if (!value || typeof value.goodsCount !== 'number' || typeof value.colorCount !== 'number') {
          throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '远端导入结果格式不正确')
        }
        return value
      })
    }
  }
}

async function fetchAllGoods(client: RemoteRequester) {
  const first = await client.request<{ items: Array<Record<string, unknown>>; total: number }>({
    path: '/api/v1/goods', query: { page: 1, pageSize: 100 }
  })
  if (!first.ok || !Array.isArray(first.value?.items)) throw responseFailure(first)
  const items = [...first.value.items]
  const pages = Math.ceil(first.value.total / 100)
  for (let page = 2; page <= pages; page += 1) {
    const next = await client.request<{ items: Array<Record<string, unknown>>; total: number }>({
      path: '/api/v1/goods', query: { page, pageSize: 100 }
    })
    if (!next.ok) throw responseFailure(next)
    items.push(...next.value.items)
  }
  return items.map(toLocalGoodsSnapshot)
}

function toLocalGoodsSnapshot(item: Record<string, unknown>) {
  const mapImage = (value: unknown) => value && typeof value === 'object' && 'id' in value ? `ims-image://remote/${String(value.id)}` : null
  const mapColor = (raw: Record<string, unknown>) => ({
    id: Number(raw.id), code: String(raw.code), colorName: String(raw.colorName ?? ''),
    colorNameSource: (raw.colorNameSource as 'auto' | 'input' | undefined) ?? 'input',
    colorHex: String(raw.colorHex), colorHexSource: (raw.colorHexSource as 'auto' | 'picker' | 'input' | undefined) ?? 'input',
    imageUrl: mapImage(raw.image), stock: Number(raw.stock), unitPrice: Number(raw.unitPrice), weight: Number(raw.weight)
  })
  const colors = Array.isArray(item.colors) ? item.colors.map((color) => mapColor(color as Record<string, unknown>)) : []
  return {
    id: Number(item.id), name: String(item.name ?? ''), articleNumber: String(item.articleNumber),
    imageUrl: mapImage(item.image), unitPrice: Number(item.unitPrice), cartonSize: String(item.cartonSize ?? ''),
    volume: Number(item.volume), capacity: Number(item.capacity), weight: Number(item.weight),
    stock: colors.reduce((sum, color) => sum + color.stock, 0), colors,
    createdAt: String(item.createdAt), updatedAt: String(item.updatedAt)
  }
}

async function uploadImageChange(client: RemoteRequester, image: GoodsInput['image'] | undefined, uploadedIds: string[]) {
  if (!image || image.kind !== 'replace') return { kind: 'keep' as const }
  const extension = image.extension.toLowerCase()
  const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
  if (!mime[extension]) throw new RemoteGoodsError('INVALID_INPUT', '图片格式不受支持')
  const form = new FormData()
  form.append('file', new Blob([Uint8Array.from(image.data)], { type: mime[extension] }), `image.${extension === 'jpeg' ? 'jpg' : extension}`)
  const response = await client.request<{ id: string }>({ method: 'POST', path: '/api/v1/images', form, timeoutMs: 120_000 })
  if (!response.ok || typeof response.value?.id !== 'string') throw responseFailure(response)
  uploadedIds.push(response.value.id)
  return { kind: 'replace' as const, imageId: response.value.id }
}

async function cleanupUploaded(client: RemoteRequester, ids: string[]): Promise<void> {
  for (const id of [...new Set(ids)]) {
    try { await client.request({ method: 'DELETE', path: `/api/v1/images/${encodeURIComponent(id)}` }) } catch { /* best effort */ }
  }
}

function apiError(code: string, message: string, status?: number, requestId?: string): RemoteGoodsError {
  return new RemoteGoodsError(code, message, { status, requestId })
}

function responseFailure(response: { ok: boolean; status?: number; error?: { code: string; message: string; requestId?: string } }) {
  if (response.ok || !response.error) return new RemoteGoodsError('INVALID_SERVER_RESPONSE', '远端响应格式不正确')
  return apiError(response.error.code, response.error.message, response.status, response.error.requestId)
}

function decimalText(value: number, decimals: number): string {
  if (!Number.isFinite(value) || value < 0) throw new RemoteGoodsError('INVALID_INPUT', '数值必须为非负数')
  return value.toFixed(decimals).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}
