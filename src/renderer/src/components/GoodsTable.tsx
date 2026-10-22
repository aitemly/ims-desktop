import { Fragment, useCallback, useEffect, useState } from 'react'
import { cartonsForStock, type Goods, type GoodsSort, type GoodsSortField } from '../../../shared/goods'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { formatMeasurement, formatPrice } from './GoodsAttributes'
import { GoodsContextMenu } from './GoodsContextMenu'
import { useGoodsSelection } from './useGoodsSelection'

interface GoodsTableProps {
  goods: Goods[]
  onEdit: (goods: Goods) => void
  onManageStock: (goods: Goods) => void
  onDelete: (goods: Goods) => void
  onDeleteMany: (goods: Goods[]) => Promise<void>
  deleting?: boolean
  loading?: boolean
  selectionKey?: string
  onSelectionCountChange?: (count: number) => void
  sort?: GoodsSort | null
  onSortChange?: (sort: GoodsSort | null) => void
}

const SUMMARY_SWATCH_LIMIT = 6

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

export function GoodsTable({ goods, onEdit, onManageStock, onDelete, onDeleteMany, deleting = false, loading = false, selectionKey, onSelectionCountChange, sort = null, onSortChange }: GoodsTableProps) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(new Set())
  const disabled = deleting || loading
  const { tableRef, selected, menu, setMenu, tableEvents } = useGoodsSelection(goods, disabled, selectionKey)
  const closeMenu = useCallback(() => setMenu(null), [setMenu])

  function sortIcon(field: GoodsSortField): 'sort' | 'arrowUp' | 'arrowDown' {
    if (sort?.field !== field) return 'sort'
    return sort.order === 'asc' ? 'arrowUp' : 'arrowDown'
  }

  function ariaSort(field: GoodsSortField): 'ascending' | 'descending' | 'none' {
    if (sort?.field !== field) return 'none'
    return sort.order === 'asc' ? 'ascending' : 'descending'
  }

  function toggleSort(field: GoodsSortField) {
    if (!onSortChange) return
    if (sort?.field !== field) {
      onSortChange({ field, order: 'asc' })
      return
    }
    if (sort.order === 'asc') {
      onSortChange({ field, order: 'desc' })
      return
    }
    onSortChange(null)
  }

  function sortLabel(name: string, field: GoodsSortField): string {
    if (sort?.field !== field) return `按${name}排序`
    return sort.order === 'asc' ? `${name}，当前升序，切换为降序` : `${name}，当前降序，取消排序`
  }

  useEffect(() => {
    onSelectionCountChange?.(selected.size)
  }, [selected.size, onSelectionCountChange])

  useEffect(() => () => onSelectionCountChange?.(0), [onSelectionCountChange])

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
    <>
      <table ref={tableRef} tabIndex={-1} className="goods-table selectable" aria-label="货品列表" {...tableEvents}>
        <thead>
          <tr>
            <th className="col-toggle" aria-label="展开" />
            <th className="col-image">主图</th>
            <th aria-sort={ariaSort('articleNumber')}>
              <button type="button" className="sort-button" aria-label={sortLabel('货号', 'articleNumber')} onClick={() => toggleSort('articleNumber')}>
                <span>货号</span>
                <Icon name={sortIcon('articleNumber')} className="sort-icon" />
              </button>
            </th>
            <th>货品名称</th>
            <th>颜色</th>
            <th className="numeric" aria-sort={ariaSort('stock')}>
              <button type="button" className="sort-button" aria-label={sortLabel('库存', 'stock')} onClick={() => toggleSort('stock')}>
                <span>库存</span>
                <Icon name={sortIcon('stock')} className="sort-icon" />
              </button>
            </th>
            <th className="numeric" aria-sort={ariaSort('unitPrice')}>
              <button type="button" className="sort-button" aria-label={sortLabel('单价（元）', 'unitPrice')} onClick={() => toggleSort('unitPrice')}>
                <span>单价（元）</span>
                <Icon name={sortIcon('unitPrice')} className="sort-icon" />
              </button>
            </th>
            <th>箱规（cm）</th>
            <th className="numeric">单箱体积（m³）</th>
            <th className="numeric">容量（个/箱）</th>
            <th className="numeric">所需箱数（箱）</th>
            <th className="numeric">重量（g）</th>
            <th aria-sort={ariaSort('updatedAt')}>
              <button type="button" className="sort-button" aria-label={sortLabel('更新时间', 'updatedAt')} onClick={() => toggleSort('updatedAt')}>
                <span>更新时间</span>
                <Icon name={sortIcon('updatedAt')} className="sort-icon" />
              </button>
            </th>
            <th className="col-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {goods.map((goods) => {
            const expanded = expandedIds.has(goods.id)
            const hiddenCount = goods.colors.length - SUMMARY_SWATCH_LIMIT

            return (
              <Fragment key={goods.id}>
                <tr data-goods-id={goods.id} aria-selected={selected.has(goods.id)} className={`${expanded ? 'expanded ' : ''}${selected.has(goods.id) ? 'selected' : ''}`}>
                  <td className="col-toggle">
                    <button
                      type="button"
                      className="icon-button"
                      aria-expanded={expanded}
                      aria-controls={`color-detail-${goods.id}`}
                      aria-label={`${expanded ? '收起' : '展开'} ${goods.articleNumber} 的颜色`}
                      onClick={() => toggle(goods.id)}
                    >
                      <Icon name="chevron" />
                    </button>
                  </td>
                  <td className="col-image">
                    <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="small" zoomable />
                  </td>
                  <td className="cell-article mono">{goods.articleNumber}</td>
                  <td className="cell-name">{goods.name || '—'}</td>
                  <td>
                    <button
                      type="button"
                      className="color-summary"
                      aria-expanded={expanded}
                      aria-controls={`color-detail-${goods.id}`}
                      aria-label={`${goods.articleNumber}，${goods.colors.length} 种颜色`}
                      onClick={() => toggle(goods.id)}
                    >
                      <span>{goods.colors.length} 种颜色</span>
                      <span className="swatch-row">
                        {goods.colors.slice(0, SUMMARY_SWATCH_LIMIT).map((color) => (
                          <ColorSwatch key={color.id} name={color.colorName} hex={color.colorHex} imageUrl={color.imageUrl} zoomable />
                        ))}
                        {hiddenCount > 0 && <span className="muted">+{hiddenCount}</span>}
                      </span>
                    </button>
                  </td>
                  <td className="numeric">{goods.stock.toLocaleString('zh-CN')}</td>
                  <td className="numeric">{formatPrice(goods.unitPrice)}</td>
                  <td className="mono">{goods.cartonSize || '—'}</td>
                  <td className="numeric">{formatMeasurement(goods.volume)}</td>
                  <td className="numeric">{goods.capacity || '—'}</td>
                  <td className="numeric">{cartonsForStock(goods.stock, goods.capacity) ?? '—'}</td>
                  <td className="numeric">{formatMeasurement(goods.weight)}</td>
                  <td className="cell-time">
                    <time dateTime={goods.updatedAt}>
                      {formatDate(goods.updatedAt)}
                      <small>{formatTime(goods.updatedAt)}</small>
                    </time>
                  </td>
                  <td className="col-actions">
                    <button type="button" className="link-button" disabled={disabled} onClick={() => onManageStock(goods)}>
                      <Icon name="grid" />库存
                    </button>
                    <button type="button" className="link-button" disabled={disabled} onClick={() => onEdit(goods)}>
                      <Icon name="edit" />编辑
                    </button>
                    <button type="button" className="link-button danger" disabled={disabled} onClick={() => onDelete(goods)}>
                      <Icon name="trash" />删除
                    </button>
                  </td>
                </tr>
                {expanded && (
                  <tr data-goods-owner-id={goods.id} className={`color-detail-row${selected.has(goods.id) ? ' selected' : ''}`} id={`color-detail-${goods.id}`}>
                    <td colSpan={14}>
                      <table className="color-table">
                        <thead>
                          <tr>
                            <th>颜色编码</th>
                            <th>颜色名称</th>
                            <th>颜色值</th>
                            <th className="numeric">库存</th>
                            <th className="numeric">单价（元）</th>
                            <th className="numeric">重量（g）</th>
                          </tr>
                        </thead>
                        <tbody>
                          {goods.colors.map((color) => (
                            <tr key={color.id}>
                              <td className="mono">{color.code}</td>
                              <td>
                                <span className="color-label">
                                  <ColorSwatch name={color.colorName || color.code} hex={color.colorHex} imageUrl={color.imageUrl} zoomable />
                                  {color.colorName || '—'}
                                </span>
                              </td>
                              <td className="mono muted">{color.imageUrl ? '图片色样' : color.colorHex}</td>
                              <td className="numeric">{color.stock.toLocaleString('zh-CN')}</td>
                              <td className="numeric">{formatPrice(color.unitPrice)}</td>
                              <td className="numeric">{formatMeasurement(color.weight)}</td>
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
      {menu && !disabled && <GoodsContextMenu {...menu} count={selected.size} onClose={closeMenu} onDelete={() => {
        closeMenu()
        void onDeleteMany(goods.filter((item) => selected.has(item.id)))
      }} />}
    </>
  )
}
