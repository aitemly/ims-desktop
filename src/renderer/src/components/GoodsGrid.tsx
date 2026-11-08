import type { Goods } from '../../../shared/goods'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { GoodsAttributes } from './GoodsAttributes'

interface GoodsGridProps {
  goods: Goods[]
  onEdit: (goods: Goods) => void
  onManageStock: (goods: Goods) => void
  onDelete: (goods: Goods) => void
}

export function GoodsGrid({ goods, onEdit, onManageStock, onDelete }: GoodsGridProps) {
  return (
    <ul className="goods-grid" aria-label="货品卡片">
      {goods.map((goods) => (
        <li key={goods.id} className="goods-card">
          <div className="card-visual">
            <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="cover" zoomable />
            <span className="card-color-count">{goods.colors.length} 种颜色</span>
          </div>
          <div className="card-body">
            <h3 className="mono" title={goods.articleNumber}>{goods.articleNumber}</h3>
            <p className="card-meta" title={goods.name}>{goods.name || '—'}</p>
            <GoodsAttributes value={goods} />
            <details className="card-color-details">
              <summary className="card-color-toggle">
                <span>颜色 <span className="muted">({goods.colors.length})</span></span>
                <Icon name="chevron" />
              </summary>
              <ul className="color-chips">
                {goods.colors.map((color) => (
                  <li key={color.id} className="card-color" title={color.imageUrl ? `${color.colorName} · 图片色样` : `${color.colorName} ${color.colorHex}`}>
                    <div className="card-color-heading">
                      <ColorSwatch name={color.colorName || color.code} hex={color.colorHex} imageUrl={color.imageUrl} zoomable />
                      <span className="mono">{color.code}</span>
                      <span className="muted">{color.colorName || '—'}</span>
                    </div>
                    <GoodsAttributes value={color} />
                  </li>
                ))}
              </ul>
            </details>
          </div>
          <div className="card-actions">
            <button type="button" className="link-button" onClick={() => onManageStock(goods)}>
              <Icon name="grid" />库存
            </button>
            <button type="button" className="link-button" onClick={() => onEdit(goods)}>
              <Icon name="edit" />编辑
            </button>
            <button type="button" className="link-button danger" onClick={() => onDelete(goods)}>
              <Icon name="trash" />删除
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}
