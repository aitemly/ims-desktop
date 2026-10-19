import { useCallback, useEffect, useMemo, useState } from 'react'
import { APP_DISPLAY_NAME } from '../../shared/app-info'
import type { Goods } from '../../shared/goods'
import { GoodsForm } from './components/GoodsForm'
import { GoodsGrid } from './components/GoodsGrid'
import { GoodsTable } from './components/GoodsTable'
import { Icon } from './components/Icon'

type ViewMode = 'table' | 'grid'
type Editing = { goods: Goods | null } | null

function matchesKeyword(goods: Goods, keyword: string): boolean {
  return (
    goods.articleNumber.toLowerCase().includes(keyword) ||
    goods.name.toLowerCase().includes(keyword) ||
    goods.colors.some((color) => color.code.toLowerCase().includes(keyword))
  )
}

function App() {
  const [goods, setGoods] = useState<Goods[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')
  const [viewMode, setViewMode] = useState<ViewMode>('table')
  const [editing, setEditing] = useState<Editing>(null)

  const reload = useCallback(async () => {
    try {
      setGoods(await window.goodsApi.list())
      setError(null)
    } catch (cause) {
      console.error('Failed to load goods:', cause)
      setError('加载货品失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const visibleGoods = useMemo(() => {
    const normalized = keyword.trim().toLowerCase()
    return normalized ? goods.filter((goods) => matchesKeyword(goods, normalized)) : goods
  }, [goods, keyword])

  const overview = useMemo(
    () => ({
      stock: goods.reduce((total, goods) => total + goods.stock, 0),
      colors: goods.reduce((total, goods) => total + goods.colors.length, 0),
      images: goods.filter((goods) => goods.imageUrl).length
    }),
    [goods]
  )
  const overviewUnavailable = loading || (error !== null && goods.length === 0)

  async function handleDelete(goods: Goods) {
    if (!window.confirm(`确定删除货品「${goods.articleNumber}（${goods.name}）」及其全部颜色吗？`)) {
      return
    }
    try {
      await window.goodsApi.remove(goods.id)
      await reload()
    } catch (cause) {
      console.error('Failed to delete goods:', cause)
      setError('删除货品失败')
    }
  }

  function renderContent() {
    if (loading) {
      return (
        <div className="empty-state" role="status">
          <span className="loading-spinner" />
          <p>正在加载货品…</p>
        </div>
      )
    }
    if (error && goods.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="alert" />
          </span>
          <h2>暂时无法加载货品</h2>
          <p>请重试以获取你的货品信息。</p>
          <button type="button" className="button" onClick={() => void reload()}>
            重新加载
          </button>
        </div>
      )
    }
    if (goods.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="box" />
          </span>
          <h2>从第一件货品开始</h2>
          <p>添加货品信息、上传主图，在这里轻松管理每一种颜色。</p>
          <button type="button" className="button primary" onClick={() => setEditing({ goods: null })}>
            <Icon name="plus" /> 新增货品
          </button>
        </div>
      )
    }
    if (visibleGoods.length === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="search" />
          </span>
          <h2>没有找到匹配的货品</h2>
          <p>没有匹配「{keyword.trim()}」的货品，试试其他货号、名称或颜色编码。</p>
          <button type="button" className="button" onClick={() => setKeyword('')}>
            清除搜索
          </button>
        </div>
      )
    }

    const viewProps = {
      goods: visibleGoods,
      onEdit: (goods: Goods) => setEditing({ goods }),
      onDelete: (goods: Goods) => void handleDelete(goods)
    }
    return viewMode === 'table' ? <GoodsTable {...viewProps} /> : <GoodsGrid {...viewProps} />
  }

  return (
    <div className="app-shell">
      <div className="main-layout">
        <header className="topbar">
          <div className="breadcrumb">
            <span>工作空间</span>
            <Icon name="chevron" />
            <span>货品管理</span>
          </div>
          <span className="local-badge"><i className="status-dot" /> 本地模式</span>
        </header>

        <main className="content" id="main-content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">GOODS WORKSPACE</div>
              <h1>货品管理</h1>
              <p>整理货品与规格，让每一件好物井然有序。</p>
            </div>
            <button type="button" className="button primary" onClick={() => setEditing({ goods: null })}>
              <Icon name="plus" /> 新增货品
            </button>
          </div>

          <section className="overview" aria-label="货品概览" aria-busy={loading}>
            <article className="overview-card">
              <div>
                <p>货品总数</p>
                <strong>{overviewUnavailable ? '—' : goods.length.toLocaleString('zh-CN')}<span>件货品</span></strong>
                <small>你的全部货品档案</small>
              </div>
              <span className="stat-icon green"><Icon name="box" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>库存总数</p>
                <strong>{overviewUnavailable ? '—' : overview.stock.toLocaleString('zh-CN')}<span>件库存</span></strong>
                <small>全部货品的颜色库存合计</small>
              </div>
              <span className="stat-icon purple"><Icon name="grid" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>颜色总数</p>
                <strong>{overviewUnavailable ? '—' : overview.colors.toLocaleString('zh-CN')}<span>种颜色</span></strong>
                <small>全部货品的颜色记录</small>
              </div>
              <span className="stat-icon blue"><Icon name="layers" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>已配置主图</p>
                <strong>{overviewUnavailable ? '—' : overview.images.toLocaleString('zh-CN')}<span>件货品</span></strong>
                <small>{goods.length > 0 ? `还有 ${goods.length - overview.images} 件货品待完善主图` : '用图片展示货品的细节'}</small>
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
                <h2 id="catalog-title">货品目录</h2>
                <span className="count-badge">{goods.length}</span>
              </div>
              <span className="catalog-hint">所有货品，尽在一处</span>
            </div>
            <div className="catalog-toolbar">
              <label className="search-field">
                <Icon name="search" />
                <input
                  type="search"
                  className="search-input"
                  aria-label="搜索货品"
                  placeholder="搜索货号、名称或颜色编码…"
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
                {loading ? '正在加载…' : error ? '货品数据加载异常' : `共 ${goods.length} 件货品${keyword.trim() ? ` · 找到 ${visibleGoods.length} 件` : ''}`}
              </span>
              <span><Icon name="check" /> 数据保存在本机</span>
            </footer>
          </section>
          <p className="workspace-note">{APP_DISPLAY_NAME} <span>·</span> 简单管理，专注货品</p>
        </main>
      </div>

      {editing && (
        <GoodsForm
          key={editing.goods?.id ?? 'new'}
          goods={editing.goods}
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
