import type {
  ColorHexSource,
  ColorNameSource,
  GoodsImageChange,
  GoodsInput
} from '@ims/contracts'

export interface ImageBlobLike {
  readonly name: string
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface ColorDraftPayload {
  readonly id?: number
  readonly code: string
  readonly colorName: string
  readonly colorNameSource: ColorNameSource
  readonly colorHex: string
  readonly colorHexSource: ColorHexSource
  readonly stock: string
  readonly unitPrice: string
  readonly weight: string
  readonly newImage: ImageBlobLike | null
  readonly imageRemoved: boolean
}

export interface GoodsDraftPayloadInput {
  readonly name: string
  readonly articleNumber: string
  readonly attributes: {
    readonly unitPrice: string
    readonly cartonSize: string
    readonly volume: string
    readonly capacity: string
    readonly weight: string
  }
  readonly colors: readonly ColorDraftPayload[]
  readonly newImage: ImageBlobLike | null
  readonly imageRemoved: boolean
  readonly stock: number
}

export type ReadImageBytes = (file: ImageBlobLike) => Promise<Uint8Array>

const defaultReadBytes: ReadImageBytes = async (file) => new Uint8Array(await file.arrayBuffer())

export function imageExtensionFromName(fileName: string): string {
  const dotIndex = fileName.lastIndexOf('.')
  return dotIndex >= 0 ? fileName.slice(dotIndex + 1).toLowerCase() : ''
}

/** 提交前纯校验：返回用户可读错误文案，null 表示通过。 */
export function validateGoodsDraftForSubmit(draft: GoodsDraftPayloadInput): string | null {
  if (draft.colors.length === 0) return '请至少添加一种颜色'
  const numericEmpty = [draft.attributes.unitPrice, draft.attributes.capacity, draft.attributes.weight].some((value) => value.trim() === '') ||
    draft.colors.some((color) => color.stock.trim() === '' || color.unitPrice.trim() === '' || color.weight.trim() === '')
  if (numericEmpty) return '数值字段不能为空，请填写 0 或具体数值'
  if (!Number.isSafeInteger(draft.stock)) return '货品总库存超出允许范围'
  return null
}

/** 将表单草稿组装为 GoodsInput（含文件到字节 DTO 的转换，读取器可注入便于测试）。 */
export async function buildGoodsInput(
  draft: GoodsDraftPayloadInput,
  readBytes: ReadImageBytes = defaultReadBytes
): Promise<GoodsInput> {
  const toChange = async (file: ImageBlobLike | null, removed: boolean): Promise<GoodsImageChange> => {
    if (file) {
      return { kind: 'replace', extension: imageExtensionFromName(file.name), data: await readBytes(file) }
    }
    return removed ? { kind: 'remove' } : { kind: 'keep' }
  }

  const image = await toChange(draft.newImage, draft.imageRemoved)
  const colors = await Promise.all(draft.colors.map(async (color) => ({
    id: color.id,
    code: color.code,
    colorName: color.colorName,
    colorNameSource: color.colorNameSource,
    colorHex: color.colorHex,
    colorHexSource: color.colorHexSource,
    image: await toChange(color.newImage, color.imageRemoved),
    stock: Number(color.stock),
    unitPrice: Number(color.unitPrice),
    weight: Number(color.weight)
  })))

  return {
    name: draft.name,
    articleNumber: draft.articleNumber,
    unitPrice: Number(draft.attributes.unitPrice),
    cartonSize: draft.attributes.cartonSize,
    volume: Number(draft.attributes.volume),
    capacity: Number(draft.attributes.capacity),
    weight: Number(draft.attributes.weight),
    image,
    colors
  }
}
