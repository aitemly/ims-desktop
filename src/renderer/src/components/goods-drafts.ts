import type { GoodsAttributes, Color } from '../../../shared/goods'

export interface AttributeDraft {
  unitPrice: string
  volume: string
  weight: string
}

export interface ColorDraft extends AttributeDraft {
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

export function createColorDraft(defaults: AttributeDraft, color?: Color): ColorDraft {
  nextDraftKey += 1
  return {
    key: nextDraftKey,
    code: color?.code ?? '',
    colorName: color?.colorName ?? '',
    colorHex: color?.colorHex ?? '#1F2A44',
    stock: String(color?.stock ?? 0),
    ...(color ? attributeDraft(color) : defaults)
  }
}
