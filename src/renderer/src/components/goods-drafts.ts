import type { GoodsAttributes, Color } from '../../../shared/goods'

export interface AttributeDraft {
  unitPrice: string
  volume: string
  weight: string
}

export interface ColorDraft extends AttributeDraft {
  key: number
  id?: number
  code: string
  colorName: string
  colorHex: string
  stock: string
  imageUrl: string | null
  newImage: File | null
  imageRemoved: boolean
}

let nextDraftKey = 0

export function attributeDraft(attributes?: GoodsAttributes): AttributeDraft {
  return {
    unitPrice: String(attributes?.unitPrice ?? 0),
    volume: String(attributes?.volume ?? 0),
    weight: String(attributes?.weight ?? 0)
  }
}

export function createColorDraft(defaults: AttributeDraft, color?: Color, code = ''): ColorDraft {
  nextDraftKey += 1
  return {
    key: nextDraftKey,
    id: color?.id,
    code: color?.code ?? code,
    colorName: color?.colorName ?? '',
    colorHex: color?.colorHex ?? '#1F2A44',
    stock: String(color?.stock ?? 0),
    imageUrl: color?.imageUrl ?? null,
    newImage: null,
    imageRemoved: false,
    ...(color ? attributeDraft(color) : defaults)
  }
}
