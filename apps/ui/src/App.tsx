import { useCallback, useEffect, useRef, useState } from 'react'
import { APP_DISPLAY_NAME } from '@ims/contracts'
import { isDataSourceTransitionReadError } from '@ims/contracts'
import { OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError, type Goods, type GoodsPage, type GoodsSort } from '@ims/contracts'
import { importSummaryText } from '@ims/contracts'
import { ConfirmDialog } from './components/ConfirmDialog'
import { DataSourceSwitcher } from './components/DataSourceSwitcher'
import { GoodsForm } from './components/GoodsForm'
import { formatPriceCents, renderDecimal } from './components/GoodsAttributes'
import { GoodsGrid } from './components/GoodsGrid'
import { GoodsStockDialog } from './components/GoodsStockDialog'
import { GoodsTable } from './components/GoodsTable'
import { Icon } from './components/Icon'
import { ImageViewerHost } from './components/ImageViewer'
import { GoodsExportDialog } from './components/GoodsExportDialog'
import { GoodsImportDialog } from './components/GoodsImportDialog'
import { useOverlayScrollbar } from './components/useOverlayScrollbar'
import { AuthGate, useAuthState } from './components/AuthGate'
import { SettingsProvider, useSettingsPanel } from './components/settings/SettingsProvider'
import { SettingsPage } from './components/settings/SettingsPage'
import { UpdateProvider, useUpdate } from './components/update/UpdateProvider'
import { UpdateBanner } from './components/update/UpdateBanner'
import { RemoteProvider } from './components/remote/RemoteProvider'
import { WorkspaceGate } from './components/remote/WorkspaceGate'
import { SwitchGuardProvider, useSwitchGuard } from './components/switch-guard'
import { useDataSourceState } from './components/use-data-source-state'
import { useAdapter } from './context/adapter'

type ViewMode = 'table' | 'grid'
type Editing = { goods: Goods | null } | null

interface CatalogQuery {
  keyword: string
  viewMode: ViewMode
  page: number
  pageSize: number
  revision: number
  sort: GoodsSort | null
}

const GRID_PAGE_SIZE = 24
const SEARCH_DEBOUNCE_MS = 250

function sameSort(a: GoodsSort | null, b: GoodsSort | null): boolean {
  return (a?.field ?? null) === (b?.field ?? null) && (a?.order ?? null) === (b?.order ?? null)
}

function GoodsWorkspaceContent({ onLogout }: { onLogout: () => Promise<void> }) {
  const adapter = useAdapter()
  const { auth } = useAuthState()
  const settingsPanel = useSettingsPanel()
  const { state: updateState } = useUpdate()
  const { state: dataSourceState } = useDataSourceState()
  const canUndo = dataSourceState?.capabilities?.undo !== false
  const canImport = dataSourceState?.capabilities?.importExcel !== false
  const [query, setQuery] = useState<CatalogQuery>({ keyword: '', viewMode: 'table', page: 1, pageSize: 10, revision: 0, sort: null })
  // The input updates immediately, the query follows once typing settles.
  const [keywordInput, setKeywordInput] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)
  const [data, setData] = useState<(GoodsPage & { query: CatalogQuery }) | null>(null)
  const [failure, setFailure] = useState<{ query: CatalogQuery; message: string } | null>(null)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [stockEditing, setStockEditing] = useState<Goods | null>(null)
  const [transfer, setTransfer] = useState<'import' | 'export' | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Goods[] | null>(null)
  const [deleting, setDeleting] = useState(false)
  useSwitchGuard(pendingDelete ? '删除确认窗口尚未关闭，请先确认或取消删除' : null)
  const [selectedCount, setSelectedCount] = useState(0)
  const deletingRef = useRef(false)
  const toastCounterRef = useRef(0)
  const [toast, setToast] = useState<{ id: number; message: string; undoable: boolean } | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const focusReturnRef = useRef<HTMLElement | null>(null)
  const lastFocusRef = useRef<HTMLElement | null>(null)
  const scrollThumbRef = useOverlayScrollbar(contentRef)
  const { keyword, viewMode, pageSize } = query
  const goods = data?.items ?? []
  const total = data?.total ?? 0
  const overview = data?.overview ?? { total: 0, stock: 0, colors: 0, stockVolume: null, stockCartons: null, totalValueCents: '0' }
  const loading = data?.query !== query && failure?.query !== query
  // A pending debounced search has not started its request yet, but the
  // region is still busy until the results arrive.
  const busy = loading || keywordInput !== keyword
  const loadError = failure?.query === query ? failure.message : null
  const error = logoutError ?? mutationError
  const page = data?.page ?? 1
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const hasMore = data !== null && data.page * data.pageSize < total
  const selectionHint = deleting ? '正在删除…' : selectedCount > 0 ? `已选择 ${selectedCount} 件货品 · 右键进行批量操作 · Esc 取消选择` : '拖动选择多行 · ⌘A / Ctrl+A 全选当前页 · 右键进行批量操作'

  const reload = useCallback(() => {
    setMutationError(null)
    setQuery((current) => ({ ...current, page: current.viewMode === 'grid' ? 1 : current.page, revision: current.revision + 1 }))
  }, [])

  // 本地服务子进程崩溃恢复或外部数据源通知时后台重查列表；不递增 generation、不重挂载，未提交表单草稿保留。
  const lastDataSourcePushRef = useRef<{ generation: number; active: string | null; transitioning: boolean } | null>(null)
  useEffect(() => {
    if (!dataSourceState) return
    const prev = lastDataSourcePushRef.current
    lastDataSourcePushRef.current = { generation: dataSourceState.generation, active: dataSourceState.active, transitioning: dataSourceState.transitioning }
    if (!prev || dataSourceState.active !== 'local' || dataSourceState.transitioning) return
    if (prev.generation === dataSourceState.generation && prev.active === 'local' && !prev.transitioning) {
      reload()
    }
  }, [dataSourceState, reload])

  // 编辑后：默认排序（更新时间倒序）会把货品移到最前，回第 1 页能看到结果；
  // 显式排序时留在当前页，不丢失浏览位置
  function pageAfterEdit(current: CatalogQuery): number {
    return current.viewMode === 'table' && current.sort !== null ? current.page : 1
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery((current) => current.keyword === keywordInput ? current : { ...current, keyword: keywordInput, page: 1 })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [keywordInput])

  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    void adapter.business.goods.listPage({
      page: query.page,
      pageSize: query.viewMode === 'grid' ? GRID_PAGE_SIZE : query.pageSize,
      keyword: query.keyword,
      sort: query.sort ?? undefined
    }).then((result) => {
      if (cancelled) return
      // The backend clamps a page that no longer exists, e.g. after the last
      // row of the last page was deleted. Follow the page it actually served.
      const servedQuery = result.page === query.page ? query : { ...query, page: result.page }
      setData((previous) => {
        const append = query.viewMode === 'grid' && query.page > 1 && previous !== null &&
          previous.query.viewMode === 'grid' && previous.query.keyword === query.keyword &&
          previous.query.revision === query.revision && sameSort(previous.query.sort, query.sort) &&
          previous.page + 1 === result.page
        return { ...result, items: append ? [...previous.items, ...result.items] : result.items, query: servedQuery }
      })
      if (servedQuery !== query) setQuery(servedQuery)
    }).catch((cause: unknown) => {
      if (cancelled) return
      if (isDataSourceTransitionReadError(cause)) {
        // 切换屏障/读取消属于预期生命周期：切换落定后自动重取，不闪假错误横幅或错误日志
        retryTimer = setTimeout(() => {
          if (!cancelled) setQuery((current) => ({ ...current }))
        }, 200)
        return
      }
      console.error('Failed to load goods:', cause)
      setFailure({ query, message: query.viewMode === 'grid' && query.page > 1 ? '加载更多货品失败' : '加载货品失败' })
    })
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer) }
  }, [query])

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
  }, [keyword, viewMode, pageSize, viewMode === 'table' ? query.page : 1, query.revision, query.sort])

  useEffect(() => {
    if (viewMode !== 'grid' || loading || loadError || !hasMore || !loadMoreRef.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setQuery((current) => current === data?.query ? { ...current, page: data.page + 1 } : current)
      }
    }, { root: contentRef.current, rootMargin: '0px 0px 200px 0px' })
    observer.observe(loadMoreRef.current)
    return () => observer.disconnect()
  }, [viewMode, loading, loadError, hasMore, data])

  function applyKeyword(keyword: string) {
    setKeywordInput(keyword)
    setQuery((current) => current.keyword === keyword ? current : { ...current, keyword, page: 1 })
  }

  function setViewMode(viewMode: ViewMode) {
    setQuery((current) => current.viewMode === viewMode ? current : { ...current, viewMode, page: 1 })
  }

  function setSort(sort: GoodsSort | null) {
    setQuery((current) => sameSort(current.sort, sort) ? current : { ...current, sort, page: 1 })
  }

  async function handleLogout() {
    if (loggingOut) return
    setLogoutError(null)
    setLoggingOut(true)
    try {
      await onLogout()
    } catch {
      setLogoutError('退出登录失败，请重试')
    } finally {
      setLoggingOut(false)
    }
  }

  function retry() {
    if (logoutError) {
      void handleLogout()
      return
    }
    if (mutationError) {
      reload()
      return
    }
    setMutationError(null)
    setQuery((current) => ({ ...current }))
  }

  const overviewUnavailable = data === null

  function showToast(message: string, undoable: boolean) {
    toastCounterRef.current += 1
    setToast({ id: toastCounterRef.current, message, undoable })
  }

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast((current) => (current?.id === toast.id ? null : current)), 6000)
    return () => clearTimeout(timer)
  }, [toast])

  const handleUndo = useCallback(async () => {
    if (deletingRef.current || !canUndo) return
    try {
      const result = await adapter.business.goods.undo()
      if (result.ok) {
        showToast(result.summary, false)
        reload()
      } else {
        showToast(result.message, false)
      }
    } catch (cause) {
      if (isOutcomeUnknownError(cause)) {
        console.warn('Remote undo outcome is unknown; asking user to review before retry')
        showToast(OUTCOME_UNKNOWN_MESSAGE, false)
      } else {
        console.error('Failed to undo:', cause)
        showToast('撤销失败，请重试', false)
      }
    }
  }, [reload, canUndo])

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (!canUndo) return
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z' || event.shiftKey) return
      // Block undo while any modal (dialogs or the aria-modal ImageViewer overlay) is open
      // or the standalone settings page covers the workspace.
      if (settingsPanel.isOpen || editing || stockEditing || transfer || pendingDelete) return
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      event.preventDefault()
      void handleUndo()
    }
    document.addEventListener('keydown', handleKeydown)
    return () => document.removeEventListener('keydown', handleKeydown)
  }, [settingsPanel.isOpen, editing, stockEditing, transfer, pendingDelete, handleUndo, canUndo])

  // Remember the element that opened an overlay so focus can go back to it.
  function rememberFocus() {
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('[role="menu"], [aria-modal="true"]')) {
      // A menu item that unmounts with the menu is not a valid target.
      focusReturnRef.current = lastFocusRef.current
      return
    }
    focusReturnRef.current = active instanceof HTMLElement ? active : null
  }

  // Fallback for triggers that lose focus before the overlay opens, e.g. a
  // context-menu item that unmounts with the menu.
  useEffect(() => {
    function track(event: FocusEvent) {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target.closest('dialog, [role="menu"], [aria-modal="true"]')) return
      lastFocusRef.current = target
    }
    document.addEventListener('focusin', track)
    return () => document.removeEventListener('focusin', track)
  }, [])

  const overlayOpen = editing !== null || stockEditing !== null || transfer !== null || pendingDelete !== null

  useEffect(() => {
    if (overlayOpen) return
    const element = focusReturnRef.current ?? lastFocusRef.current
    focusReturnRef.current = null
    if (element && element.isConnected) element.focus({ preventScroll: true })
  }, [overlayOpen])

  function openEditor(goods: Goods | null) {
    rememberFocus()
    setEditing({ goods })
  }

  function openStock(goods: Goods) {
    rememberFocus()
    setStockEditing(goods)
  }

  function openTransfer(kind: 'import' | 'export') {
    rememberFocus()
    setTransfer(kind)
  }

  function requestDelete(items: Goods[]) {
    if (items.length === 0) return
    rememberFocus()
    setPendingDelete(items)
  }
  async function handleDeleteMany(items: Goods[]) {
    if (deletingRef.current || items.length === 0) return
    const target = items[0]
    const label = items.length === 1 ? `货品「${target.articleNumber}${target.name ? `（${target.name}）` : ''}」` : `所选 ${items.length} 件货品`
    deletingRef.current = true
    setDeleting(true)
    try {
      if (items.length === 1) await adapter.business.goods.remove(target.id)
      else await adapter.business.goods.removeMany(items.map((item) => item.id))
      reload()
      showToast(`已删除${label}`, true)
    } catch (cause) {
      if (isOutcomeUnknownError(cause)) {
        console.warn('Remote delete outcome is unknown; asking user to review before retry')
        setMutationError(OUTCOME_UNKNOWN_MESSAGE)
      } else {
        console.error('Failed to delete goods:', cause)
        setMutationError('删除货品失败')
      }
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }

  const deleteLabel = pendingDelete === null
    ? ''
    : pendingDelete.length === 1
      ? `货品「${pendingDelete[0].articleNumber}${pendingDelete[0].name ? `（${pendingDelete[0].name}）` : ''}」`
      : `所选 ${pendingDelete.length} 件货品`

  function renderContent() {
    // Keep the table mounted while changing its order or page, so its header
    // focus and horizontal scroll position survive the request.
    const keepTable = viewMode === 'table' && data?.query.viewMode === 'table' && goods.length > 0 &&
      data.query.keyword === keyword && data.query.pageSize === pageSize && data.query.revision === query.revision
    if (loading && !keepTable && (viewMode === 'table' || query.page === 1)) {
      return (
        <div className="empty-state">
          <span className="loading-spinner" />
          <p>正在加载货品…</p>
        </div>
      )
    }
    if (loadError && (viewMode === 'table' || query.page === 1)) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="alert" />
          </span>
          <h2>暂时无法加载货品</h2>
          <p>请重试以获取你的货品信息。</p>
          <button type="button" className="button" onClick={retry}>
            重新加载
          </button>
        </div>
      )
    }
    if (overview.total === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="box" />
          </span>
          <h2>从第一件货品开始</h2>
          <p>添加货品信息、上传主图，在这里轻松管理每一种颜色。</p>
          <button type="button" className="button primary" onClick={() => openEditor(null)}>
            <Icon name="plus" /> 新增货品
          </button>
        </div>
      )
    }
    if (total === 0) {
      return (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name="search" />
          </span>
          <h2>没有找到匹配的货品</h2>
          <p>没有匹配「{keyword.trim()}」的货品，试试其他货号、名称或颜色编码。</p>
          <button type="button" className="button" onClick={() => applyKeyword('')}>
            清除搜索
          </button>
        </div>
      )
    }

    const viewProps = {
      goods,
      onEdit: (goods: Goods) => openEditor(goods),
      onManageStock: (goods: Goods) => openStock(goods),
      onDelete: (goods: Goods) => requestDelete([goods])
    }
    return viewMode === 'table' ? (
      <GoodsTable key={String(pageSize)} {...viewProps} onDeleteMany={requestDelete} deleting={deleting} loading={loading} selectionKey={`${query.page}:${query.keyword}:${query.sort?.field ?? ''}:${query.sort?.order ?? ''}:${query.revision}`} onSelectionCountChange={setSelectedCount} sort={query.sort} onSortChange={setSort} />
    ) : (
      <>
        <GoodsGrid {...viewProps} />
        <div ref={loadMoreRef} className="grid-load-more">
          {loading ? <><span className="loading-spinner" />正在加载更多货品…</> : loadError ? (
            <button type="button" className="button" onClick={retry}>重新加载更多</button>
          ) : hasMore ? '向下滚动加载更多' : '已加载全部货品'}
        </div>
      </>
    )
  }

  // Announcements live outside the scrolling data area, so they are not
  // silenced by the region that is being replaced.
  const catalogStatus = loading && (viewMode === 'table' || query.page === 1)
    ? '正在加载货品…'
    : viewMode === 'grid' && query.page > 1
      ? (loading ? '正在加载更多货品…' : loadError ? '加载更多货品失败' : hasMore ? '向下滚动加载更多' : '已加载全部货品')
      : ''

  return (
    <>
      <div className="app-shell" hidden={settingsPanel.isOpen}>
      <div className="main-layout">
        <header className="topbar">
          <div className="breadcrumb">
            <span>工作空间</span>
            <Icon name="chevron" />
            <span>货品管理</span>
          </div>
          <div className="topbar-actions">
            <button
              type="button"
              className={`version-trigger${updateState?.status === 'available' || updateState?.status === 'downloaded' ? ' has-update' : ''}`}
              aria-label="查看版本信息与检查更新"
              title={updateState?.status === 'available' ? `发现新版本 v${updateState.availableVersion}，点击查看` : `当前版本 v${updateState?.currentVersion ?? ''}，点击检查更新`}
              onClick={() => settingsPanel.open('about')}
            >
              v{updateState?.currentVersion ?? '…'}
              {(updateState?.status === 'available' || updateState?.status === 'downloaded') && (
                <span className="version-trigger-dot" aria-hidden="true" />
              )}
            </button>
            <DataSourceSwitcher />
            {auth.loginEnabled && (
              <button type="button" className="button topbar-logout" disabled={loggingOut} onClick={() => void handleLogout()}>
                {loggingOut ? '正在退出…' : '退出登录'}
              </button>
            )}
            <button
              type="button"
              className="icon-button settings-trigger"
              aria-label="打开全局设置"
              title="全局设置 (⌘,)"
              onClick={settingsPanel.open}
            >
              <Icon name="settings" />
            </button>
          </div>
        </header>

        <UpdateBanner />
        <a href="#catalog-content" className="skip-link">跳到货品列表</a>

        <main className="content" id="main-content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">GOODS WORKSPACE</div>
              <h1>货品管理</h1>
              <p>整理货品与规格，让每一件好物井然有序。</p>
            </div>
            <div className="page-actions">
              <button type="button" className="button" disabled={!canImport} title={!canImport ? '当前数据源不支持 Excel 导入' : undefined} onClick={() => openTransfer('import')}><Icon name="upload" />批量导入</button>
              <button type="button" className="button" onClick={() => openTransfer('export')}><Icon name="download" />批量导出</button>
              <button type="button" className="button primary" onClick={() => openEditor(null)}>
                <Icon name="plus" /> 新增货品
              </button>
            </div>
          </div>

          <section className="overview" aria-label="货品概览">
            <article className="overview-card">
              <div>
                <p>货品与颜色</p>
                <strong>
                  {overviewUnavailable ? '—' : overview.total.toLocaleString('zh-CN')}<span>件货品</span>
                  {overviewUnavailable ? '—' : overview.colors.toLocaleString('zh-CN')}<span>种颜色</span>
                </strong>
                <small>全部货品档案与颜色记录</small>
              </div>
              <span className="stat-icon green"><Icon name="box" /></span>
            </article>
            <article className="overview-card">
              <div>
                <p>库存总数</p>
                <strong>
                  {overviewUnavailable ? '—' : overview.stock.toLocaleString('zh-CN')}<span>件库存</span>
                  {overviewUnavailable || overview.stockVolume === null ? '—' : renderDecimal(overview.stockVolume.toLocaleString('zh-CN', { maximumFractionDigits: 2 }))}<span>m³</span>
                  {overviewUnavailable || overview.stockCartons === null ? '—' : overview.stockCartons.toLocaleString('zh-CN')}<span>箱</span>
                </strong>
                <small>全部货品的颜色库存合计，及按容量折算的占用体积与箱数</small>
              </div>
              <span className="stat-icon purple"><Icon name="grid" /></span>
            </article>
            <article className="overview-card overview-value">
              <div>
                <p>货品总值</p>
                <strong title={overviewUnavailable ? undefined : `${formatPriceCents(overview.totalValueCents)} 元`}>{overviewUnavailable ? '—' : renderDecimal(formatPriceCents(overview.totalValueCents))}<span>元</span></strong>
                <small>全部颜色单价 × 对应库存之和</small>
              </div>
              <span className="stat-icon green"><Icon name="money" /></span>
            </article>
          </section>

          <UnknownOutcomeBanner />
          {error && (
            <p className="banner-error" role="alert">
              <Icon name="alert" />{error}
              <button type="button" className="link-button" onClick={retry}>{logoutError ? '重新登录' : isOutcomeUnknownError({ message: error }) ? '刷新核对' : '重试'}</button>
            </p>
          )}

          <section className="catalog" aria-labelledby="catalog-title">
            <div className="catalog-heading">
              <div>
                <h2 id="catalog-title">货品目录</h2>
                <span className="count-badge">{total}</span>
              </div>
              {viewMode === 'table' && !loading && !loadError && goods.length > 0 ? (
                <span className="goods-selection-status" role="status" title={selectionHint}>{selectionHint}</span>
              ) : <span className="catalog-hint">所有货品，尽在一处</span>}
            </div>
            <div className="catalog-toolbar">
              <label className="search-field">
                <Icon name="search" />
                <input
                  type="search"
                  className="search-input"
                  aria-label="搜索货品"
                  placeholder="搜索货号、名称或颜色编码…"
                  value={keywordInput}
                  onChange={(event) => setKeywordInput(event.target.value)}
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
            <p className="sr-only" role="status">{catalogStatus}</p>
            <div className="catalog-scroll">
              <div
                ref={contentRef}
                id="catalog-content"
                className={`catalog-content ${viewMode === 'grid' ? 'grid-content' : ''}`}
                aria-busy={busy}
                role="region"
                aria-label={viewMode === 'table' ? '货品列表数据' : '货品卡片数据'}
                tabIndex={-1}
              >
                {renderContent()}
              </div>
              <div ref={scrollThumbRef} className="catalog-scroll-thumb" aria-hidden="true" />
            </div>
            <footer className="catalog-footer">
              <span role="status">
                {loading ? '正在加载…' : loadError ? '货品数据加载异常' : (
                  `共 ${overview.total} 件货品${keyword.trim() ? ` · 找到 ${total} 件` : ''}` +
                  (total > 0 ? viewMode === 'table' ? ` · 第 ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} 件` : ` · 已加载 ${goods.length} 件` : '')
                )}
              </span>
              {viewMode === 'table' ? (
                <nav className="pagination" aria-label="货品列表分页">
                  <label className="page-size">
                    每页
                    <select
                      aria-label="每页条数"
                      value={pageSize}
                      onChange={(event) => setQuery((current) => ({ ...current, pageSize: Number(event.target.value), page: 1 }))}
                    >
                      {[5, 10, 20, 50, 100].map((size) => <option key={size} value={size}>{size} 条</option>)}
                    </select>
                  </label>
                  <button type="button" className="button page-button" disabled={loading || !!loadError || page <= 1} onClick={() => setQuery((current) => ({ ...current, page: page - 1 }))}>上一页</button>
                  <span aria-live="polite">第 {total === 0 ? 0 : page} / {total === 0 ? 0 : pageCount} 页</span>
                  <button type="button" className="button page-button" disabled={loading || !!loadError || page >= pageCount} onClick={() => setQuery((current) => ({ ...current, page: page + 1 }))}>下一页</button>
                </nav>
              ) : <span><Icon name="check" /> 数据保存在本机</span>}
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
            const wasEdit = editing.goods !== null
            setEditing(null)
            setMutationError(null)
            setQuery((current) => ({ ...current, page: wasEdit ? pageAfterEdit(current) : 1, revision: current.revision + 1 }))
          }}
        />
      )}
      {transfer === 'export' && <GoodsExportDialog viewMode={viewMode} keyword={keyword} onClose={() => setTransfer(null)} onExported={(format) => {
        setTransfer(null)
        showToast(`已导出 ${format === 'xlsx' ? 'Excel' : 'PDF'} 文件`, false)
      }} />}
      {transfer === 'import' && <GoodsImportDialog onClose={() => setTransfer(null)} onImported={(result) => {
        setTransfer(null)
        setQuery((current) => ({ ...current, page: 1, revision: current.revision + 1 }))
        showToast(`导入完成 · ${importSummaryText(result)}`, false)
      }} />}
      {stockEditing && (
        <GoodsStockDialog
          key={stockEditing.id}
          goods={stockEditing}
          onClose={() => setStockEditing(null)}
          onSaved={() => {
            setStockEditing(null)
            setMutationError(null)
            setQuery((current) => ({ ...current, page: pageAfterEdit(current), revision: current.revision + 1 }))
            showToast('库存已更新', true)
          }}
        />
      )}
      {pendingDelete && (
        <ConfirmDialog
          title="删除货品"
          message={`确定删除${deleteLabel}吗？其全部颜色记录也会一并删除。`}
          confirmLabel="删除"
          danger
          onConfirm={() => void handleDeleteMany(pendingDelete)}
          onClose={() => setPendingDelete(null)}
        />
      )}
      <span className="sr-only" role="status">{toast?.message ?? ''}</span>
      {toast && (
        <div className="toast">
          <span>{toast.message}</span>
          {toast.undoable && canUndo && (
            <button type="button" className="link-button" onClick={() => void handleUndo()}>
              撤销（⌘Z）
            </button>
          )}
        </div>
      )}
      <ImageViewerHost />
      </div>
    </>
  )
}

function UnknownOutcomeBanner() {
  const adapter = useAdapter()
  const { state } = useDataSourceState()
  const count = state?.unknownOutcomeCount ?? 0
  if (count === 0) return null
  return (
    <p className="banner-error outcome-unknown-banner" role="status">
      <Icon name="alert" />有 {count} 笔远端写入结果未确认，请恢复连接并刷新列表核对，确认前请勿重复提交。
      <button type="button" className="link-button" onClick={() => { void adapter.business.dataSource.acknowledgeUnknownOutcomes?.() }}>已核对</button>
    </p>
  )
}

function SettingsOverlay() {
  const settingsPanel = useSettingsPanel()
  return settingsPanel.isOpen
    ? <SettingsPage onClose={settingsPanel.close} initialSection={settingsPanel.requestedSection} />
    : null
}

function App() {
  return (
    <SwitchGuardProvider>
      <AuthGate>
        {(onLogout) => (
          <SettingsProvider>
            <UpdateProvider>
              <RemoteProvider>
                <WorkspaceGate onLogout={onLogout}>
                  <GoodsWorkspaceContent onLogout={onLogout} />
                </WorkspaceGate>
                {/* 设置页位于 WorkspaceGate 之外但在 Settings/Update/Remote Provider 内：工作区未挂载时也可达 */}
                <SettingsOverlay />
              </RemoteProvider>
            </UpdateProvider>
          </SettingsProvider>
        )}
      </AuthGate>
    </SwitchGuardProvider>
  )
}

export default App
