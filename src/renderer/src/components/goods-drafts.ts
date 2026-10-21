import type { GoodsAttributes, Color, ColorHexSource, ColorNameSource } from '../../../shared/goods'
import { DEFAULT_COLOR_HEX, volumeFromCartonSize } from '../../../shared/goods'
import { colorNameFromHex } from '../../../shared/color-names'

export interface AttributeDraft {
  unitPrice: string
  cartonSize: string
  volume: string
  capacity: string
  weight: string
}

export interface ColorDraft {
  unitPrice: string
  weight: string
  key: number
  id?: number
  code: string
  colorName: string
  colorNameSource: ColorNameSource
  colorHex: string
  colorHexSource: ColorHexSource
  stock: string
  imageUrl: string | null
  newImage: File | null
  imageRemoved: boolean
}

let nextDraftKey = 0

export function attributeDraft(attributes?: GoodsAttributes): AttributeDraft {
  return {
    unitPrice: String(attributes?.unitPrice ?? 0),
    cartonSize: attributes?.cartonSize ?? '',
    volume: String(attributes?.volume ?? 0),
    capacity: String(attributes?.capacity ?? 0),
    weight: String(attributes?.weight ?? 0)
  }
}

export function withCartonSize<T extends AttributeDraft>(attributes: T, cartonSize: string): T {
  const volume = volumeFromCartonSize(cartonSize)
  return { ...attributes, cartonSize, volume: volume === null ? '' : String(volume) }
}

export function createColorDraft(defaults: AttributeDraft, color?: Color, code = ''): ColorDraft {
  nextDraftKey += 1
  return {
    key: nextDraftKey,
    id: color?.id,
    code: color?.code ?? code,
    colorName: color?.colorName ?? colorNameFromHex(DEFAULT_COLOR_HEX) ?? '',
    colorNameSource: color ? color.colorNameSource ?? (color.colorName ? 'input' : 'auto') : 'auto',
    colorHex: color?.colorHex ?? DEFAULT_COLOR_HEX,
    colorHexSource: color ? color.colorHexSource ?? 'input' : 'auto',
    stock: String(color?.stock ?? 0),
    imageUrl: color?.imageUrl ?? null,
    newImage: null,
    imageRemoved: false,
    unitPrice: String(color?.unitPrice ?? defaults.unitPrice),
    weight: String(color?.weight ?? defaults.weight)
  }
}

export function withColorHex(color: ColorDraft, hex: string): ColorDraft {
  const name = color.colorNameSource === 'auto' ? colorNameFromHex(hex) : null
  return { ...color, colorHex: hex, ...(name !== null ? { colorName: name } : {}) }
}
