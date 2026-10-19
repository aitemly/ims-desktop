import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Product } from '../../shared/products'
import { ProductForm } from './components/ProductForm'
import { ProductGrid } from './components/ProductGrid'
import { ProductTable } from './components/ProductTable'
import { Icon } from './components/Icon'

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

  const overview = useMemo(
    () => ({
      skus: products.reduce((total, product) => total + product.skus.length, 0),
      images: products.filter((product) => product.imageUrl).length
    }),
    [products]
  )
  const overviewUnavailable = loading || (error !== null && products.length === 0)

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
      return (
        <div className="empty-state" role="status">
          <span className="loading-spinner" />
          <p>正在加载商品…</p>
        </div>
      )
    }
    if (error && products.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="alert" />
          </span>
          <h2>暂时无法加载商品</h2>
          <p>请重试以获取你的商品信息。</p>
          <button type="button" className="button" onClick={() => void reload()}>
            重新加载
          </button>
        </div>
      )
    }
    if (products.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="box" />
          </span>
          <h2>从第一件商品开始</h2>
          <p>添加商品信息、上传主图，在这里轻松管理每一个 SKU。</p>
          <button type="button" className="button primary" onClick={() => setEditing({ product: null })}>
            <Icon name="plus" /> 新增商品
          </button>
        </div>
      )
    }
    if (visibleProducts.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="search" />
          </span>
          <h2>没有找到匹配的商品</h2>
          <p>没有匹配「{keyword.trim()}」的商品，试试其他名称、货号或 SKU 编码。</p>
          <button type="button" className="button" onClick={() => setKeyword('')}>
            清除搜索
          </button>
        </div>
      )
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
      <aside className="sidebar" aria-label="工作空间导航">
        <a className="brand" href="#main-content" aria-label="IMS Local 商品管理">
          <span className="brand-mark">
            <Icon name="box" />
          </span>
          <span>
            IMS <span className="brand-light">Local</span>
            <small>商品管理工作空间</small>
          </span>
        </a>
        <div className="sidebar-section-label">工作空间</div>
        <nav>
          <a className="nav-item active" href="#main-content" aria-current="page" aria-label="商品管理" title="商品管理">
            <Icon name="box" />
            <span>商品管理</span>
            <span className="nav-count">{products.length}</span>
          </a>
        </nav>
        <div className="sidebar-bottom">
          <span className="workspace-avatar">L</span>
          <div>
            <strong>本地工作空间</strong>
            <span><i className="status-dot" /> 本地存储</span>
          </div>
        </div>
      </aside>

      <div className="main-layout">
        <header className="topbar">
          <div className="breadcrumb">
            <span>工作空间</span>
            <Icon name="chevron" />
            <span>商品管理</span>
          </div>
          <span className="local-badge"><i className="status-dot" /> 本地模式</span>
        </header>

        <main className="content" id="main-content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">PRODUCT WORKSPACE</div>
              <h1>商品管理</h1>
              <p>整理商品与规格，让每一件好物井然有序。</p>
            </div>
            <button type="button" className="button primary" onClick={() => setEditing({ product: null })}>
              <Icon name="plus" /> 新增商品
            </button>
          </div>

          <section className="overview" aria-label="商品概览" aria-busy={loading}>
            <article className="overview-card">
              <div>
                <p>商品总数</p>
                <strong>{overviewUnavailable ? '—' : products.length.toLocaleString('zh-CN')}<span>件商品</span></strong>
                <small>你的全部商品档案</small>
              </div>
              <span className="stat-icon green"><Icon name="box" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>SKU 总数</p>
                <strong>{overviewUnavailable ? '—' : overview.skus.toLocaleString('zh-CN')}<span>个规格</span></strong>
                <small>覆盖所有商品颜色与规格</small>
              </div>
              <span className="stat-icon blue"><Icon name="layers" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>已配置主图</p>
                <strong>{overviewUnavailable ? '—' : overview.images.toLocaleString('zh-CN')}<span>件商品</span></strong>
                <small>{products.length > 0 ? `还有 ${products.length - overview.images} 件商品待完善主图` : '用图片展示商品的细节'}</small>
              </div>
              <span className="stat-icon amber"><Icon name="image" /></span>
            </article>
          </section>

          {error && (
            <p className="banner-error" role="alert">
              <Icon name="alert" />{error}
              <button type="button" className="link-button" onClick={() => void reload()}>重试</button>
            </p>
          )}

          <section className="catalog" aria-labelledby="catalog-title">
            <div className="catalog-heading">
              <div>
                <h2 id="catalog-title">商品目录</h2>
                <span className="count-badge">{products.length}</span>
              </div>
              <span className="catalog-hint">所有商品，尽在一处</span>
            </div>
            <div className="catalog-toolbar">
              <label className="search-field">
                <Icon name="search" />
                <input
                  type="search"
                  className="search-input"
                  aria-label="搜索商品"
                  placeholder="搜索名称、货号或 SKU 编码…"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                />
              </label>
              <div className="segmented" role="group" aria-label="展示方式">
                <button
                  type="button"
                  aria-pressed={viewMode === 'table'}
                  className={viewMode === 'table' ? 'active' : undefined}
                  onClick={() => setViewMode('table')}
                >
                  <Icon name="list" />列表
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'grid'}
                  className={viewMode === 'grid' ? 'active' : undefined}
                  onClick={() => setViewMode('grid')}
                >
                  <Icon name="grid" />卡片
                </button>
              </div>
            </div>
            <div className={`catalog-content ${viewMode === 'grid' ? 'grid-content' : ''}`} aria-busy={loading}>
              {renderContent()}
            </div>
            <footer className="catalog-footer">
              <span role="status">
                {loading ? '正在加载…' : error ? '商品数据加载异常' : `共 ${products.length} 件商品${keyword.trim() ? ` · 找到 ${visibleProducts.length} 件` : ''}`}
              </span>
              <span><Icon name="check" /> 数据保存在本机</span>
            </footer>
          </section>
          <p className="workspace-note">IMS Local <span>·</span> 简单管理，专注商品</p>
        </main>
      </div>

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
