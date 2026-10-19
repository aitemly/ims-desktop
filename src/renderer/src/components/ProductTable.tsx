import { Fragment, useState } from 'react'
import type { Product } from '../../../shared/products'
import { ColorSwatch, ProductThumb } from './ProductVisuals'
import { Icon } from './Icon'

interface ProductTableProps {
  products: Product[]
  onEdit: (product: Product) => void
  onDelete: (product: Product) => void
}

const SUMMARY_SWATCH_LIMIT = 6

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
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
    <table className="product-table" aria-label="商品列表">
      <thead>
        <tr>
          <th className="col-toggle" aria-label="展开" />
          <th className="col-image">主图</th>
          <th>商品名称</th>
          <th>货号</th>
          <th>SKU 规格</th>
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
                    aria-controls={`sku-detail-${product.id}`}
                    aria-label={`${expanded ? '收起' : '展开'} ${product.name} 的 SKU`}
                    onClick={() => toggle(product.id)}
                  >
                    <Icon name="chevron" />
                  </button>
                </td>
                <td className="col-image">
                  <ProductThumb url={product.imageUrl} alt={product.name} className="small" />
                </td>
                <td className="cell-name">{product.name}</td>
                <td>
                  <span className="mono article-badge">{product.articleNumber}</span>
                </td>
                <td>
                  <button
                    type="button"
                    className="sku-summary"
                    aria-expanded={expanded}
                    aria-controls={`sku-detail-${product.id}`}
                    aria-label={`${product.name}，${product.skus.length} 个 SKU`}
                    onClick={() => toggle(product.id)}
                  >
                    <span>{product.skus.length} 个规格</span>
                    <span className="swatch-row">
                      {product.skus.slice(0, SUMMARY_SWATCH_LIMIT).map((sku) => (
                        <ColorSwatch key={sku.id} name={sku.colorName} hex={sku.colorHex} />
                      ))}
                      {hiddenCount > 0 && <span className="muted">+{hiddenCount}</span>}
                    </span>
                  </button>
                </td>
                <td className="cell-time">
                  <time dateTime={product.updatedAt}>
                    {formatDate(product.updatedAt)}
                    <small>{formatTime(product.updatedAt)}</small>
                  </time>
                </td>
                <td className="col-actions">
                  <button type="button" className="link-button" onClick={() => onEdit(product)}>
                    <Icon name="edit" />编辑
                  </button>
                  <button type="button" className="link-button danger" onClick={() => onDelete(product)}>
                    <Icon name="trash" />删除
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr className="sku-detail-row" id={`sku-detail-${product.id}`}>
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
