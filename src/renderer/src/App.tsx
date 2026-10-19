import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Product } from '../../shared/products'
import { ProductForm } from './components/ProductForm'
import { ProductGrid } from './components/ProductGrid'
import { ProductTable } from './components/ProductTable'

type ViewMode = 'table' | 'grid'
type Editing = { product: Product | null } | null

function matchesKeyword(product: Product, keyword: string): boolean {
  return (
    product.name.toLowerCase().includes(keyword) ||
    product.articleNumber.toLowerCase().includes(keyword) ||
    product.skus.some((sku) => sku.code.toLowerCase().includes(keyword))
  )
}

function App() {
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')
  const [viewMode, setViewMode] = useState<ViewMode>('table')
  const [editing, setEditing] = useState<Editing>(null)

  const reload = useCallback(async () => {
    try {
      setProducts(await window.productApi.list())
      setError(null)
    } catch (cause) {
      console.error('Failed to load products:', cause)
      setError('加载商品失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const visibleProducts = useMemo(() => {
    const normalized = keyword.trim().toLowerCase()
    return normalized ? products.filter((product) => matchesKeyword(product, normalized)) : products
  }, [products, keyword])

  async function handleDelete(product: Product) {
    if (!window.confirm(`确定删除商品「${product.name}」及其全部 SKU 吗？`)) {
      return
    }
    try {
      await window.productApi.remove(product.id)
      await reload()
    } catch (cause) {
      console.error('Failed to delete product:', cause)
      setError('删除商品失败')
    }
  }

  function renderContent() {
    if (loading) {
      return <p className="empty-state">加载中…</p>
    }
    if (products.length === 0) {
      return (
        <div className="empty-state">
          <p>还没有商品</p>
          <button type="button" className="button primary" onClick={() => setEditing({ product: null })}>
            新增商品
          </button>
        </div>
      )
    }
    if (visibleProducts.length === 0) {
      return <p className="empty-state">没有匹配「{keyword.trim()}」的商品</p>
    }

    const viewProps = {
      products: visibleProducts,
      onEdit: (product: Product) => setEditing({ product }),
      onDelete: (product: Product) => void handleDelete(product)
    }
    return viewMode === 'table' ? <ProductTable {...viewProps} /> : <ProductGrid {...viewProps} />
  }

  return (
    <div className="app-shell">
      <header className="toolbar">
        <div className="toolbar-title">
          <h1>商品管理</h1>
          <span className="muted">共 {products.length} 个商品</span>
        </div>
        <div className="toolbar-actions">
          <input
            type="search"
            className="search-input"
            placeholder="搜索名称 / 货号 / SKU 编码"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <div className="segmented" role="group" aria-label="展示方式">
            <button
              type="button"
              aria-pressed={viewMode === 'table'}
              className={viewMode === 'table' ? 'active' : undefined}
              onClick={() => setViewMode('table')}
            >
              列表
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'grid'}
              className={viewMode === 'grid' ? 'active' : undefined}
              onClick={() => setViewMode('grid')}
            >
              卡片
            </button>
          </div>
          <button type="button" className="button primary" onClick={() => setEditing({ product: null })}>
            新增商品
          </button>
        </div>
      </header>

      {error && <p className="banner-error">{error}</p>}

      <main className="content">{renderContent()}</main>

      {editing && (
        <ProductForm
          key={editing.product?.id ?? 'new'}
          product={editing.product}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void reload()
          }}
        />
      )}
    </div>
  )
}

export default App
