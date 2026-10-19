import { Fragment, useState } from 'react'
import type { Goods } from '../../../shared/goods'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { formatMeasurement, formatPrice } from './GoodsAttributes'

interface GoodsTableProps {
  goods: Goods[]
  onEdit: (goods: Goods) => void
  onDelete: (goods: Goods) => void
}

const SUMMARY_SWATCH_LIMIT = 6

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

export function GoodsTable({ goods, onEdit, onDelete }: GoodsTableProps) {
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
    <table className="goods-table" aria-label="货品列表">
      <thead>
        <tr>
          <th className="col-toggle" aria-label="展开" />
          <th className="col-image">主图</th>
          <th>货号</th>
          <th>货品名称</th>
          <th>SKU 规格</th>
          <th className="numeric">库存</th>
          <th className="numeric">单价（元）</th>
          <th className="numeric">体积（m³）</th>
          <th className="numeric">重量（kg）</th>
          <th>更新时间</th>
          <th className="col-actions">操作</th>
        </tr>
      </thead>
      <tbody>
        {goods.map((goods) => {
          const expanded = expandedIds.has(goods.id)
          const hiddenCount = goods.skus.length - SUMMARY_SWATCH_LIMIT

          return (
            <Fragment key={goods.id}>
              <tr className={expanded ? 'expanded' : undefined}>
                <td className="col-toggle">
                  <button
                    type="button"
                    className="icon-button"
                    aria-expanded={expanded}
                    aria-controls={`sku-detail-${goods.id}`}
                    aria-label={`${expanded ? '收起' : '展开'} ${goods.articleNumber} 的 SKU`}
                    onClick={() => toggle(goods.id)}
                  >
                    <Icon name="chevron" />
                  </button>
                </td>
                <td className="col-image">
                  <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="small" />
                </td>
                <td className="cell-article mono">{goods.articleNumber}</td>
                <td className="cell-name">{goods.name}</td>
                <td>
                  <button
                    type="button"
                    className="sku-summary"
                    aria-expanded={expanded}
                    aria-controls={`sku-detail-${goods.id}`}
                    aria-label={`${goods.articleNumber}，${goods.skus.length} 个 SKU`}
                    onClick={() => toggle(goods.id)}
                  >
                    <span>{goods.skus.length} 个规格</span>
                    <span className="swatch-row">
                      {goods.skus.slice(0, SUMMARY_SWATCH_LIMIT).map((sku) => (
                        <ColorSwatch key={sku.id} name={sku.colorName} hex={sku.colorHex} />
                      ))}
                      {hiddenCount > 0 && <span className="muted">+{hiddenCount}</span>}
                    </span>
                  </button>
                </td>
                <td className="numeric">{goods.stock.toLocaleString('zh-CN')}</td>
                <td className="numeric">{formatPrice(goods.unitPrice)}</td>
                <td className="numeric">{formatMeasurement(goods.volume)}</td>
                <td className="numeric">{formatMeasurement(goods.weight)}</td>
                <td className="cell-time">
                  <time dateTime={goods.updatedAt}>
                    {formatDate(goods.updatedAt)}
                    <small>{formatTime(goods.updatedAt)}</small>
                  </time>
                </td>
                <td className="col-actions">
                  <button type="button" className="link-button" onClick={() => onEdit(goods)}>
                    <Icon name="edit" />编辑
                  </button>
                  <button type="button" className="link-button danger" onClick={() => onDelete(goods)}>
                    <Icon name="trash" />删除
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr className="sku-detail-row" id={`sku-detail-${goods.id}`}>
                  <td colSpan={11}>
                    <table className="sku-table">
                      <thead>
                        <tr>
                          <th>SKU 编码</th>
                          <th>颜色</th>
                          <th>色值</th>
                          <th className="numeric">库存</th>
                          <th className="numeric">单价（元）</th>
                          <th className="numeric">体积（m³）</th>
                          <th className="numeric">重量（kg）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {goods.skus.map((sku) => (
                          <tr key={sku.id}>
                            <td className="mono">{sku.code}</td>
                            <td>
                              <span className="color-label">
                                <ColorSwatch name={sku.colorName} hex={sku.colorHex} />
                                {sku.colorName}
                              </span>
                            </td>
                            <td className="mono muted">{sku.colorHex}</td>
                            <td className="numeric">{sku.stock.toLocaleString('zh-CN')}</td>
                            <td className="numeric">{formatPrice(sku.unitPrice)}</td>
                            <td className="numeric">{formatMeasurement(sku.volume)}</td>
                            <td className="numeric">{formatMeasurement(sku.weight)}</td>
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
