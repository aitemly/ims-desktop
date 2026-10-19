import type { Goods } from '../../../shared/goods'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { GoodsAttributes } from './GoodsAttributes'

interface GoodsGridProps {
  goods: Goods[]
  onEdit: (goods: Goods) => void
  onDelete: (goods: Goods) => void
}

export function GoodsGrid({ goods, onEdit, onDelete }: GoodsGridProps) {
  return (
    <ul className="goods-grid">
      {goods.map((goods) => (
        <li key={goods.id} className="goods-card">
          <div className="card-visual">
            <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="cover" />
            <span className="card-sku-count">{goods.skus.length} 个 SKU</span>
          </div>
          <div className="card-body">
            <h3 className="mono" title={goods.articleNumber}>{goods.articleNumber}</h3>
            <p className="card-meta" title={goods.name}>{goods.name}</p>
            <GoodsAttributes value={goods} />
            <details className="card-sku-details">
              <summary className="card-sku-toggle">
                <span>SKU 规格 <span className="muted">({goods.skus.length})</span></span>
                <Icon name="chevron" />
              </summary>
              <ul className="sku-chips">
                {goods.skus.map((sku) => (
                  <li key={sku.id} className="card-sku" title={`${sku.colorName} ${sku.colorHex}`}>
                    <div className="card-sku-heading">
                      <ColorSwatch name={sku.colorName} hex={sku.colorHex} />
                      <span className="mono">{sku.code}</span>
                      <span className="muted">{sku.colorName}</span>
                    </div>
                    <GoodsAttributes value={sku} />
                  </li>
                ))}
              </ul>
            </details>
          </div>
          <div className="card-actions">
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
