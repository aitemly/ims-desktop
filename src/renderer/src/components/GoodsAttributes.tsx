import type { GoodsAttributes as Attributes } from '../../../shared/goods'

const priceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const measurementFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 })

export function formatPrice(value: number): string {
  return priceFormat.format(value)
}

export function formatMeasurement(value: number): string {
  return measurementFormat.format(value)
}

export function GoodsAttributes({ value }: { value: Attributes & { readonly stock: number } }) {
  return (
    <dl className="goods-attributes">
      <div><dt>库存</dt><dd>{value.stock.toLocaleString('zh-CN')}</dd></div>
      <div><dt>单价（元）</dt><dd>{formatPrice(value.unitPrice)}</dd></div>
      <div><dt>体积（cm³）</dt><dd>{formatMeasurement(value.volume)}</dd></div>
      <div><dt>重量（g）</dt><dd>{formatMeasurement(value.weight)}</dd></div>
    </dl>
  )
}
