import type { Color, Goods, GoodsInput } from '../shared/goods'
import { IMPORT_FIELDS, isImportImageField, exportValue, type ImportChange, type ImportRow, type ImportSummary } from '../shared/goods-transfer'
import { unchangedGoodsImage } from './goods-images'

function imageValue(image: GoodsInput['image'] | undefined, previous: string | null | undefined): string {
  return image?.kind === 'replace' ? '待导入图片' : previous ?? ''
}

export interface GoodsImportPlan {
  items: { input: GoodsInput; existing?: Goods; goodsChanged: boolean; colors: { input: GoodsInput['colors'][number]; existing?: Color; changed: boolean }[] }[]
  rows: ImportRow[]
  summary: ImportSummary
  baseline: string
}

export function planGoodsImport(inputs: GoodsInput[], current: Goods[]): GoodsImportPlan {
  const byArticle = new Map(current.map((goods) => [goods.articleNumber, goods]))
  const codeOwners = new Map(current.flatMap((goods) => goods.colors.map((color) => [color.code, goods.articleNumber] as const)))
  const summary: ImportSummary = { createdGoodsCount: 0, updatedGoodsCount: 0, createdColorCount: 0, updatedColorCount: 0, unchangedRowCount: 0 }
  const rows: ImportRow[] = []
  const items = inputs.map((input) => {
    const existing = byArticle.get(input.articleNumber)
    input = { ...input, image: unchangedGoodsImage(input.image, existing?.imageUrl) ? { kind: 'keep' } : input.image }
    const colorsByCode = new Map(existing?.colors.map((color) => [color.code, color]))
    const goodsChanged = !existing || input.image.kind !== 'keep' || input.name !== existing.name || input.unitPrice !== existing.unitPrice ||
      input.cartonSize !== existing.cartonSize || input.volume !== existing.volume || input.weight !== existing.weight
    const colors = input.colors.map((color) => {
      const owner = codeOwners.get(color.code)
      if (owner && owner !== input.articleNumber) throw new Error(`颜色编码已被其他货品使用：${color.code}（所属货号：${owner}）`)
      const previous = colorsByCode.get(color.code)
      color = { ...color, image: unchangedGoodsImage(color.image, previous?.imageUrl) ? { kind: 'keep' } : color.image }
      const colorHexSource = color.colorHexSource ?? (previous?.colorHex === color.colorHex ? previous.colorHexSource : 'input')
      const colorNameSource = color.colorNameSource ?? (previous?.colorName === color.colorName ? previous.colorNameSource : color.colorName ? 'input' : 'auto')
      const changed = !previous || color.image?.kind !== 'keep' || color.colorName !== previous.colorName || color.colorHex !== previous.colorHex || color.stock !== previous.stock ||
        color.unitPrice !== previous.unitPrice || color.cartonSize !== previous.cartonSize || color.volume !== previous.volume || color.weight !== previous.weight || colorHexSource !== previous.colorHexSource || colorNameSource !== previous.colorNameSource
      const values = IMPORT_FIELDS.map((field) => {
        if (field.key === 'imageUrl') return imageValue(input.image, existing?.imageUrl)
        if (field.key === 'colorImageUrl') return imageValue(color.image, previous?.imageUrl)
        if (field.key === 'code') return color.code
        if (field.key === 'colorName') return color.colorName
        if (field.key === 'colorHex') return color.colorHex
        if (field.key === 'colorStock') return color.stock
        if (field.key === 'colorUnitPrice') return color.unitPrice
        if (field.key === 'colorCartonSize') return color.cartonSize
        if (field.key === 'colorVolume') return color.volume
        if (field.key === 'colorWeight') return color.weight
        return input[field.key as 'articleNumber' | 'name' | 'unitPrice' | 'cartonSize' | 'volume' | 'weight']
      })
      const changes: ImportChange[] = []
      IMPORT_FIELDS.forEach((field, index) => {
        const before = !existing || field.dimension === 'color' && !previous ? null : exportValue(existing, previous, field.key)
        if (isImportImageField(field.key) && !before && values[index] === '') return
        if (before !== values[index]) changes.push({ field: field.key, before, after: values[index] })
      })
      const action = !existing ? 'create-goods' : !previous ? 'create-color' : goodsChanged || changed ? 'update' : 'unchanged'
      rows.push({ row: 0, action, values, changes })
      if (!previous) summary.createdColorCount++
      else if (changed) summary.updatedColorCount++
      if (action === 'unchanged') summary.unchangedRowCount++
      return { input: { ...color, colorHexSource, colorNameSource }, existing: previous, changed }
    })
    // Include colors absent from the file when checking the goods stock total.
    const stocks = new Map(existing?.colors.map((color) => [color.code, color.stock]))
    for (const color of input.colors) stocks.set(color.code, color.stock)
    if (!Number.isSafeInteger([...stocks.values()].reduce((sum, stock) => sum + stock, 0))) throw new Error('货品总库存超出允许范围')
    if (!existing) summary.createdGoodsCount++
    else if (goodsChanged || colors.some((color) => color.changed)) summary.updatedGoodsCount++
    return { input, existing, goodsChanged, colors }
  })
  // Confirm exactly the records shown in preview; unrelated catalog changes do not invalidate it.
  const baseline = JSON.stringify(items.map(({ input, existing }) => [input.articleNumber, existing ?? null]))
  return { items, rows, summary, baseline }
}
