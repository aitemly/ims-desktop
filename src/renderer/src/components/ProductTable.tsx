import { Fragment, useState } from 'react'
import type { Product } from '../../../shared/products'
import { ColorSwatch, ProductThumb } from './ProductVisuals'

interface ProductTableProps {
  products: Product[]
  onEdit: (product: Product) => void
  onDelete: (product: Product) => void
}

const SUMMARY_SWATCH_LIMIT = 6

function formatTime(value: string): string {
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

export function ProductTable({ products, onEdit, onDelete }: ProductTableProps) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(new Set())

  function toggle(id: number) {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (!next.delete(id)) {
        next.add(id)
      }
      return next
    })
  }

  return (
    <table className="product-table">
      <thead>
        <tr>
          <th className="col-toggle" aria-label="展开" />
          <th className="col-image">主图</th>
          <th>名称</th>
          <th>货号</th>
          <th>SKU</th>
          <th>更新时间</th>
          <th className="col-actions">操作</th>
        </tr>
      </thead>
      <tbody>
        {products.map((product) => {
          const expanded = expandedIds.has(product.id)
          const hiddenCount = product.skus.length - SUMMARY_SWATCH_LIMIT

          return (
            <Fragment key={product.id}>
              <tr className={expanded ? 'expanded' : undefined}>
                <td className="col-toggle">
                  <button
                    type="button"
                    className="icon-button"
                    aria-expanded={expanded}
                    aria-label={expanded ? '收起 SKU' : '展开 SKU'}
                    onClick={() => toggle(product.id)}
                  >
                    {expanded ? '▾' : '▸'}
                  </button>
                </td>
                <td className="col-image">
                  <ProductThumb url={product.imageUrl} alt={product.name} className="small" />
                </td>
                <td className="cell-name">{product.name}</td>
                <td className="mono">{product.articleNumber}</td>
                <td>
                  <button type="button" className="sku-summary" onClick={() => toggle(product.id)}>
                    <span>{product.skus.length} 个</span>
                    <span className="swatch-row">
                      {product.skus.slice(0, SUMMARY_SWATCH_LIMIT).map((sku) => (
                        <ColorSwatch key={sku.id} name={sku.colorName} hex={sku.colorHex} />
                      ))}
                      {hiddenCount > 0 && <span className="muted">+{hiddenCount}</span>}
                    </span>
                  </button>
                </td>
                <td className="muted">{formatTime(product.updatedAt)}</td>
                <td className="col-actions">
                  <button type="button" className="link-button" onClick={() => onEdit(product)}>
                    编辑
                  </button>
                  <button type="button" className="link-button danger" onClick={() => onDelete(product)}>
                    删除
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr className="sku-detail-row">
                  <td colSpan={7}>
                    <table className="sku-table">
                      <thead>
                        <tr>
                          <th>SKU 编码</th>
                          <th>颜色</th>
                          <th>色值</th>
                        </tr>
                      </thead>
                      <tbody>
                        {product.skus.map((sku) => (
                          <tr key={sku.id}>
                            <td className="mono">{sku.code}</td>
                            <td>
                              <span className="color-label">
                                <ColorSwatch name={sku.colorName} hex={sku.colorHex} />
                                {sku.colorName}
                              </span>
                            </td>
                            <td className="mono muted">{sku.colorHex}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
