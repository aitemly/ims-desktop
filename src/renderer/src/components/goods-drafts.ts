import type { GoodsAttributes, Sku } from '../../../shared/goods'

export interface AttributeDraft {
  unitPrice: string
  volume: string
  weight: string
}

export interface SkuDraft extends AttributeDraft {
  key: number
  code: string
  colorName: string
  colorHex: string
  stock: string
}

let nextDraftKey = 0

export function attributeDraft(attributes?: GoodsAttributes): AttributeDraft {
  return {
    unitPrice: String(attributes?.unitPrice ?? 0),
    volume: String(attributes?.volume ?? 0),
    weight: String(attributes?.weight ?? 0)
  }
}

export function createSkuDraft(defaults: AttributeDraft, sku?: Sku): SkuDraft {
  nextDraftKey += 1
  return {
    key: nextDraftKey,
    code: sku?.code ?? '',
    colorName: sku?.colorName ?? '',
    colorHex: sku?.colorHex ?? '#1F2A44',
    stock: String(sku?.stock ?? 0),
    ...(sku ? attributeDraft(sku) : defaults)
  }
}
