import { cartonsForStock, MEASUREMENT_DECIMALS, type GoodsAttributes as Attributes, type ColorAttributes } from '../../../shared/goods'

const priceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const measurementFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: MEASUREMENT_DECIMALS })

export function formatPrice(value: number): string {
  return priceFormat.format(value)
}

export function formatPriceCents(value: string): string {
  const cents = BigInt(value)
  return `${(cents / 100n).toLocaleString('zh-CN')}.${(cents % 100n).toString().padStart(2, '0')}`
}

export function formatMeasurement(value: number): string {
  return measurementFormat.format(value)
}

export function GoodsAttributes({ value }: { value: (Attributes | ColorAttributes) & { readonly stock: number } }) {
  const packaging = 'cartonSize' in value
  return (
    <>
      <dl className="goods-attributes">
        <div><dt>库存</dt><dd>{value.stock.toLocaleString('zh-CN')}</dd></div>
        <div><dt>单价（元）</dt><dd>{formatPrice(value.unitPrice)}</dd></div>
        {!packaging && <div><dt>重量（g）</dt><dd>{formatMeasurement(value.weight)}</dd></div>}
      </dl>
      {packaging && <section className="packaging-section" aria-label="货品包装属性">
        <h4 className="packaging-title">包装属性</h4>
        <dl className="goods-attributes">
          <div><dt>箱规（cm）</dt><dd>{value.cartonSize || '—'}</dd></div>
          <div><dt>单箱体积（m³）</dt><dd>{formatMeasurement(value.volume)}</dd></div>
          <div><dt>容量（个/箱）</dt><dd>{value.capacity || '—'}</dd></div>
          <div><dt>所需箱数（箱）</dt><dd>{cartonsForStock(value.stock, value.capacity) ?? '—'}</dd></div>
          <div><dt>重量（g）</dt><dd>{formatMeasurement(value.weight)}</dd></div>
        </dl>
      </section>}
    </>
  )
}
