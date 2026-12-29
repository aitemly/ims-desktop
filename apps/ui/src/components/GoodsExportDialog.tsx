import { useEffect, useMemo, useRef, useState } from 'react'
import type { Goods } from '@ims/contracts'
import { EXPORT_FIELDS, type ExportDimension, type ExportField, type ExportPreview } from '@ims/contracts'
import { decoratePdfHtml, DEFAULT_PDF_OPTIONS } from '@ims/contracts'
import { Icon } from './Icon'
import { useSwitchGuard } from './switch-guard'
import { useAdapter } from '../context/adapter'

interface Props {
  viewMode: 'table' | 'grid'
  keyword: string
  onClose: () => void
  onExported: (format: ExportFormat) => void
}
type ExportFormat = 'xlsx' | 'pdf'
const DEFAULT_FIELDS: Record<ExportDimension, ExportField[]> = {
  goods: ['articleNumber', 'name', 'imageUrl', 'unitPrice', 'cartonSize', 'volume', 'capacity', 'cartonCount', 'weight', 'stock', 'colorCount'],
  color: ['articleNumber', 'name', 'code', 'colorName', 'colorHex', 'colorImageUrl', 'colorStock', 'colorUnitPrice', 'colorWeight']
}
// 与主进程 SQL 的 lower() 一致：列值只折叠 ASCII 大小写，关键词在 goods.ts 里已整体小写
const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase())
function matches(goods: Goods, keyword: string): boolean {
  const text = keyword.trim().toLowerCase()
  return !text || [goods.articleNumber, goods.name, ...goods.colors.map((color) => color.code)].some((value) => asciiLower(value).includes(text))
}

export function GoodsExportDialog({ viewMode, keyword, onClose, onExported }: Props) {
  const adapter = useAdapter()
  useSwitchGuard('批量导出窗口尚未关闭，请先完成导出或关闭窗口')
  const ref = useRef<HTMLDialogElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [goods, setGoods] = useState<Goods[] | null>(null)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [search, setSearch] = useState(keyword)
  const [limit, setLimit] = useState(100)
  const [dimension, setDimension] = useState<ExportDimension>('goods')
  const [fields, setFields] = useState<ExportField[]>(DEFAULT_FIELDS.goods)
  const [format, setFormat] = useState<ExportFormat>(viewMode === 'table' ? 'xlsx' : 'pdf')
  const [preview, setPreview] = useState<ExportPreview | null>(null)
  const [previewReady, setPreviewReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pdfOptions, setPdfOptions] = useState({ ...DEFAULT_PDF_OPTIONS })

  const companyNameError = !pdfOptions.companyName.trim()
  const watermarkError = pdfOptions.watermarkEnabled && !pdfOptions.watermarkText.trim()
  const pdfOptionsValid = !companyNameError && !watermarkError
  const previewHtml = useMemo(() => preview && (format === 'pdf' ? decoratePdfHtml(preview.html, pdfOptions) : preview.html), [preview, format, pdfOptions])
  const latestHtmlRef = useRef(previewHtml)
  latestHtmlRef.current = previewHtml
  const filtered = useMemo(() => (goods ?? []).filter((item) => matches(item, search)), [goods, search])
  const availableFields = EXPORT_FIELDS.filter((field) => dimension === 'color' || field.dimension === 'goods')
  const allSelected = filtered.length > 0 && filtered.every((item) => selected.has(item.id))
  // 「重新加载」保留已勾选：只为新出现的货品补齐默认勾选
  const seenIdsRef = useRef<Set<number>>(new Set())

  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    searchRef.current?.focus()
    return () => {
      if (dialog?.open) dialog.close()
    }
  }, [])
  useEffect(() => { setPreviewReady(false) }, [previewHtml])
  useEffect(() => {
    let canceled = false
    setError(null)
    void adapter.business.goods.list().then((items) => {
      if (canceled) return
      setGoods(items)
      // 先在 updater 外登记新货品：StrictMode 开发模式会把 updater 调用两次，
      // 第二次若再读到已登记的 ID 就会漏选。
      const unseen = items.filter((item) => !seenIdsRef.current.has(item.id))
      for (const item of unseen) seenIdsRef.current.add(item.id)
      setSelected((current) => {
        const next = new Set(current)
        for (const item of unseen) {
          if (matches(item, keyword)) next.add(item.id)
        }
        return next
      })
    }).catch(() => { if (!canceled) setError('加载导出货品失败，请重试') })
    return () => { canceled = true }
  }, [keyword, revision])

  function toggle(id: number) {
    setSelected((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  async function prepare() {
    setBusy(true)
    setError(null)
    try {
      const result = await adapter.business.transfer.prepareExport({
        goodsIds: (goods ?? []).filter((item) => selected.has(item.id)).map((item) => item.id),
        dimension, format, fields: availableFields.filter((field) => fields.includes(field.key)).map((field) => field.key)
      })
      if (result.ok) { setPreviewReady(false); setPreview(result.value) }
      else setError(result.message)
    } catch { setError('生成预览失败，请重试') } finally { setBusy(false) }
  }

  async function save() {
    if (!preview) return
    setBusy(true)
    setError(null)
    try {
      const result = await adapter.business.transfer.saveExport(preview.token, format === 'pdf' ? pdfOptions : undefined)
      if (!result.ok) setError(result.message)
      else if (!result.value.canceled) onExported(format)
    } catch { setError('导出失败，请检查保存位置后重试') } finally { setBusy(false) }
  }

  return <dialog ref={ref} className="goods-dialog transfer-dialog" aria-labelledby="export-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}>
    <div className="transfer-layout">
      <header className="dialog-header">
        <span className="stat-icon green"><Icon name="download" /></span>
        <div><h2 id="export-title">{preview ? '确认导出预览' : '批量导出货品'}</h2>
          <p>{format === 'xlsx' ? 'Excel 工作簿（.xlsx）' : 'PDF 文档（.pdf）'} · {dimension === 'goods' ? '一件货品一条记录' : '一种颜色一条记录'}</p></div>
        <button type="button" className="icon-button" aria-label="关闭导出弹窗" disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </header>
      {preview ? <div className="transfer-preview">
        <p className="transfer-summary" aria-live="polite">共 {preview.goodsCount} 件货品 · {preview.rowCount} 条记录 · {fields.length} 个字段。请核对下方内容，确认后选择保存位置。</p>
        {format === 'pdf' && <fieldset className="pdf-export-settings" disabled={busy}>
          <legend>PDF 样式设置</legend>
          <div className="pdf-export-options">
            <label className="pdf-export-text">页眉公司名称<input type="text" maxLength={60} aria-label="页眉公司名称" value={pdfOptions.companyName}
              aria-invalid={companyNameError || undefined}
              aria-describedby={companyNameError ? 'pdf-company-error' : undefined}
              onChange={(event) => setPdfOptions((current) => ({ ...current, companyName: event.target.value }))} /></label>
            {companyNameError && <span className="field-error" id="pdf-company-error">请输入页眉公司名称</span>}
            <label className="pdf-watermark-toggle"><input type="checkbox" checked={pdfOptions.watermarkEnabled}
              onChange={(event) => setPdfOptions((current) => ({ ...current, watermarkEnabled: event.target.checked }))} />添加水印</label>
            <label className="pdf-export-text">水印文字<input type="text" maxLength={80} aria-label="水印文字"
              disabled={!pdfOptions.watermarkEnabled} value={pdfOptions.watermarkText}
              aria-invalid={watermarkError || undefined}
              aria-describedby={watermarkError ? 'pdf-watermark-error' : undefined}
              onChange={(event) => setPdfOptions((current) => ({ ...current, watermarkText: event.target.value }))} /></label>
            {watermarkError && <span className="field-error" id="pdf-watermark-error">启用水印时请输入水印文字</span>}
          </div>
          <p className="transfer-hint">页眉、页脚和水印应用于每一页；页码自动生成，导出时间以实际保存时为准。</p>
        </fieldset>}
        <iframe title="导出数据预览" sandbox="" srcDoc={previewHtml ?? ''} data-ready={previewReady} onLoad={(event) => {
          // 仅当加载完成的是最新一份预览时才解除主按钮禁用，避免竞态导致永久禁用
          if ((event.target as HTMLIFrameElement).srcdoc === (latestHtmlRef.current ?? '')) setPreviewReady(true)
        }} />
      </div> : <div className="transfer-body">
        <section className="transfer-section">
          <h3>1. 选择货品 <span className="muted">已选 {selected.size} 件 / 全库 {goods?.length ?? 0} 件</span></h3>
          <p className="transfer-hint">默认选择当前搜索的全部结果，包含其他分页和未加载的货品。可搜索后继续勾选。</p>
          <input ref={searchRef} className="transfer-search" type="search" aria-label="搜索待导出货品" placeholder="搜索货号、名称或颜色编码…" value={search}
            onChange={(event) => { setSearch(event.target.value); setLimit(100) }} />
          <div className="transfer-selection-tools">
            <label><input type="checkbox" checked={allSelected} disabled={!filtered.length || busy} onChange={() => setSelected((current) => {
              const next = new Set(current)
              for (const item of filtered) { if (allSelected) next.delete(item.id); else next.add(item.id) }
              return next
            })} /> 选择全部搜索结果（{filtered.length} 件）</label>
            <button type="button" className="link-button" onClick={() => setSelected(new Set())}>清空选择</button>
          </div>
          <div className="transfer-goods-list" role="group" aria-label="待导出货品">
            {goods === null ? error ? <div className="transfer-goods-error"><p className="form-error" role="alert">{error}</p><button type="button" className="button" onClick={() => setRevision((value) => value + 1)}>重新加载</button></div> : <p role="status">正在加载全部货品…</p> : filtered.length === 0 ? <p>没有匹配的货品</p> : filtered.slice(0, limit).map((item) =>
              <label key={item.id} className="transfer-goods-option"><input type="checkbox" checked={selected.has(item.id)} onChange={() => toggle(item.id)} />
                <span><strong className="mono">{item.articleNumber}</strong><small>{item.name || '未命名货品'}</small></span>
                <span className="muted">{item.colors.length} 种颜色</span></label>)}
            {filtered.length > limit && <button type="button" className="button" onClick={() => setLimit((value) => value + 100)}>加载更多货品</button>}
          </div>
        </section>
        <section className="transfer-section">
          <h3>2. 选择导出格式、维度与字段</h3>
          <div className="transfer-dimensions" role="group" aria-label="导出格式">
            {(['xlsx', 'pdf'] as const).map((value) => <label key={value}><input type="radio" name="export-format" value={value} checked={format === value}
              onChange={() => setFormat(value)} />{value === 'xlsx' ? 'Excel 工作簿' : 'PDF 文档'}</label>)}
          </div>
          <div className="transfer-dimensions" role="group" aria-label="导出维度">
            {(['goods', 'color'] as const).map((value) => <label key={value}><input type="radio" name="dimension" value={value} checked={dimension === value}
              onChange={() => { setDimension(value); setFields(DEFAULT_FIELDS[value]) }} />{value === 'goods' ? '货品维度' : '颜色维度'}</label>)}
          </div>
          <div className="transfer-selection-tools"><span className="muted">已选 {fields.length} 个字段</span><button type="button" className="link-button"
            onClick={() => setFields(fields.length === availableFields.length ? [] : availableFields.map((field) => field.key))}>{fields.length === availableFields.length ? '清空字段' : '全选字段'}</button></div>
          <div className="transfer-fields">{availableFields.map((field) => <label key={field.key}><input type="checkbox" checked={fields.includes(field.key)}
            onChange={() => setFields((current) => current.includes(field.key) ? current.filter((key) => key !== field.key) : [...current, field.key])} />{field.label}</label>)}</div>
          <p className="transfer-hint">图片嵌入导出文件；缺失图片显示为空。只导出所选字段。</p>
        </section>
      </div>}
      <footer className="dialog-footer">
        {error && <p className="form-error" role="alert">{error}</p>}
        {preview ? <button type="button" className="button" disabled={busy} onClick={() => { setPreview(null); setError(null) }}>返回修改</button> : <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>}
        <button type="button" className="button primary" disabled={busy || (preview ? !previewReady || format === 'pdf' && !pdfOptionsValid : !goods || selected.size === 0 || fields.length === 0)} onClick={() => void (preview ? save() : prepare())}>
          <Icon name="check" />{busy ? '正在处理…' : preview ? `确认导出 ${format === 'xlsx' ? 'Excel' : 'PDF'}` : '预览导出数据'}</button>
      </footer>
    </div>
  </dialog>
}
