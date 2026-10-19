import type { Product } from '../../../shared/products'
import { ColorSwatch, ProductThumb } from './ProductVisuals'
import { Icon } from './Icon'

interface ProductGridProps {
  products: Product[]
  onEdit: (product: Product) => void
  onDelete: (product: Product) => void
}

export function ProductGrid({ products, onEdit, onDelete }: ProductGridProps) {
  return (
    <ul className="product-grid">
      {products.map((product) => (
        <li key={product.id} className="product-card">
          <div className="card-visual">
            <ProductThumb url={product.imageUrl} alt={product.name} className="cover" />
            <span className="card-sku-count">{product.skus.length} 个 SKU</span>
          </div>
          <div className="card-body">
            <h3 title={product.name}>{product.name}</h3>
            <p className="card-meta">
              货号 <span className="mono">{product.articleNumber}</span>
            </p>
            <ul className="sku-chips">
              {product.skus.map((sku) => (
                <li key={sku.id} className="sku-chip" title={`${sku.colorName} ${sku.colorHex}`}>
                  <ColorSwatch name={sku.colorName} hex={sku.colorHex} />
                  <span className="mono">{sku.code}</span>
                  <span className="muted">{sku.colorName}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="card-actions">
            <button type="button" className="link-button" onClick={() => onEdit(product)}>
              <Icon name="edit" />编辑
            </button>
            <button type="button" className="link-button danger" onClick={() => onDelete(product)}>
              <Icon name="trash" />删除
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}
