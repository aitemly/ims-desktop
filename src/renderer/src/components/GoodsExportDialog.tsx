import { useEffect, useRef, useState } from 'react'
import type { Goods } from '../../../shared/goods'
import { EXPORT_FIELDS, type ExportDimension, type ExportField, type ExportPreview } from '../../../shared/goods-transfer'
import { decoratePdfHtml, DEFAULT_PDF_OPTIONS } from '../../../shared/pdf-export'
import { Icon } from './Icon'

interface Props {
  viewMode: 'table' | 'grid'
  keyword: string
  onClose: () => void
  onExported: () => void
}
const DEFAULT_FIELDS: Record<ExportDimension, ExportField[]> = {
  goods: ['articleNumber', 'name', 'imageUrl', 'unitPrice', 'cartonSize', 'volume', 'weight', 'stock', 'colorCount'],
  color: ['articleNumber', 'name', 'code', 'colorName', 'colorHex', 'colorImageUrl', 'colorStock', 'colorUnitPrice', 'colorCartonSize', 'colorVolume', 'colorWeight']
}
function matches(goods: Goods, keyword: string): boolean {
  const text = keyword.trim().toLowerCase()
  return !text || [goods.articleNumber, goods.name, ...goods.colors.map((color) => color.code)].some((value) => value.toLowerCase().includes(text))
}

export function GoodsExportDialog({ viewMode, keyword, onClose, onExported }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const [goods, setGoods] = useState<Goods[] | null>(null)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [search, setSearch] = useState(keyword)
  const [limit, setLimit] = useState(100)
  const [dimension, setDimension] = useState<ExportDimension>('goods')
  const [fields, setFields] = useState<ExportField[]>(DEFAULT_FIELDS.goods)
  const [preview, setPreview] = useState<ExportPreview | null>(null)
  const [previewReady, setPreviewReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pdfOptions, setPdfOptions] = useState({ ...DEFAULT_PDF_OPTIONS })
  const format = viewMode === 'table' ? 'xlsx' : 'pdf'
  const pdfOptionsValid = !!pdfOptions.companyName.trim() && (!pdfOptions.watermarkEnabled || !!pdfOptions.watermarkText.trim())
  const previewHtml = preview && (format === 'pdf' ? decoratePdfHtml(preview.html, pdfOptions) : preview.html)
  const filtered = (goods ?? []).filter((item) => matches(item, search))
  const availableFields = EXPORT_FIELDS.filter((field) => dimension === 'color' || field.dimension === 'goods')
  const allSelected = filtered.length > 0 && filtered.every((item) => selected.has(item.id))

  useEffect(() => { ref.current?.showModal() }, [])
  useEffect(() => { setPreviewReady(false) }, [previewHtml])
  useEffect(() => {
    let canceled = false
    setError(null)
    void window.goodsApi.list().then((items) => {
      if (canceled) return
      setGoods(items)
      setSelected(new Set(items.filter((item) => matches(item, keyword)).map((item) => item.id)))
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
      const result = await window.goodsTransferApi.prepareExport({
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
      const result = await window.goodsTransferApi.saveExport(preview.token, format === 'pdf' ? pdfOptions : undefined)
      if (!result.ok) setError(result.message)
      else if (!result.value.canceled) onExported()
    } catch { setError('导出失败，请检查保存位置后重试') } finally { setBusy(false) }
  }

  return <dialog ref={ref} className="goods-dialog transfer-dialog" aria-labelledby="export-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}>
    <div className="transfer-layout">
      <header className="dialog-header">
        <span className="stat-icon green"><Icon name="download" /></span>
        <div><h2 id="export-title">{preview ? '确认导出预览' : '批量导出货品'}</h2>
          <p>{viewMode === 'table' ? '列表视图 · Excel 工作簿（.xlsx）' : '卡片视图 · PDF 文档（.pdf）'} · {dimension === 'goods' ? '一件货品一条记录' : '一种颜色一条记录'}</p></div>
        <button type="button" className="icon-button" aria-label="关闭导出弹窗" disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </header>
      {preview ? <div className="transfer-preview">
        <p className="transfer-summary">共 {preview.goodsCount} 件货品 · {preview.rowCount} 条记录 · {fields.length} 个字段。请核对下方内容，确认后选择保存位置。</p>
        {format === 'pdf' && <fieldset className="pdf-export-settings" disabled={busy}>
          <legend>PDF 样式设置</legend>
          <div className="pdf-export-options">
            <label className="pdf-export-text">页眉公司名称<input type="text" aria-label="页眉公司名称" maxLength={60} required value={pdfOptions.companyName}
              onChange={(event) => setPdfOptions((current) => ({ ...current, companyName: event.target.value }))} /></label>
            <label className="pdf-watermark-toggle"><input type="checkbox" checked={pdfOptions.watermarkEnabled}
              onChange={(event) => setPdfOptions((current) => ({ ...current, watermarkEnabled: event.target.checked }))} />添加水印</label>
            <label className="pdf-export-text">水印文字<input type="text" aria-label="水印文字" maxLength={80} required={pdfOptions.watermarkEnabled}
              disabled={!pdfOptions.watermarkEnabled} value={pdfOptions.watermarkText}
              onChange={(event) => setPdfOptions((current) => ({ ...current, watermarkText: event.target.value }))} /></label>
          </div>
          <p className="transfer-hint">页眉、页脚和水印应用于每一页；页码自动生成，导出时间以实际保存时为准。</p>
        </fieldset>}
        <iframe title="导出数据预览" sandbox="" srcDoc={previewHtml ?? ''} onLoad={() => setPreviewReady(true)} data-ready={previewReady} />
      </div> : <div className="transfer-body">
        <section className="transfer-section">
          <h3>1. 选择货品 <span className="muted">已选 {selected.size} / {goods?.length ?? 0} 件</span></h3>
          <p className="transfer-hint">默认选择当前搜索的全部结果，包含其他分页和未加载的货品。可搜索后继续勾选。</p>
          <input className="transfer-search" type="search" aria-label="搜索待导出货品" placeholder="搜索货号、名称或颜色编码…" value={search}
            onChange={(event) => { setSearch(event.target.value); setLimit(100) }} />
          <div className="transfer-selection-tools">
            <label><input type="checkbox" checked={allSelected} disabled={!filtered.length || busy} onChange={() => setSelected((current) => {
              const next = new Set(current)
              for (const item of filtered) { if (allSelected) next.delete(item.id); else next.add(item.id) }
              return next
            })} /> 选择全部搜索结果（{filtered.length} 件）</label>
            <button className="link-button" type="button" onClick={() => setSelected(new Set())}>清空选择</button>
          </div>
          <div className="transfer-goods-list" aria-label="待导出货品">
            {goods === null ? error ? <button className="button" onClick={() => setRevision((value) => value + 1)}>重新加载</button> : <p role="status">正在加载全部货品…</p> : filtered.length === 0 ? <p>没有匹配的货品</p> : filtered.slice(0, limit).map((item) =>
              <label key={item.id} className="transfer-goods-option"><input type="checkbox" checked={selected.has(item.id)} onChange={() => toggle(item.id)} />
                <span><strong className="mono">{item.articleNumber}</strong><small>{item.name || '未命名货品'}</small></span>
                <span className="muted">{item.colors.length} 种颜色</span></label>)}
            {filtered.length > limit && <button className="button" onClick={() => setLimit((value) => value + 100)}>加载更多货品</button>}
          </div>
        </section>
        <section className="transfer-section">
          <h3>2. 选择导出维度与字段</h3>
          <div className="transfer-dimensions" role="group" aria-label="导出维度">
            {(['goods', 'color'] as const).map((value) => <label key={value}><input type="radio" name="dimension" value={value} checked={dimension === value}
              onChange={() => { setDimension(value); setFields(DEFAULT_FIELDS[value]) }} />{value === 'goods' ? '货品维度' : '颜色维度'}</label>)}
          </div>
          <div className="transfer-selection-tools"><span className="muted">已选 {fields.length} 个字段</span><button className="link-button" type="button"
            onClick={() => setFields(fields.length === availableFields.length ? [] : availableFields.map((field) => field.key))}>{fields.length === availableFields.length ? '清空字段' : '全选字段'}</button></div>
          <div className="transfer-fields">{availableFields.map((field) => <label key={field.key}><input type="checkbox" checked={fields.includes(field.key)}
            onChange={() => setFields((current) => current.includes(field.key) ? current.filter((key) => key !== field.key) : [...current, field.key])} />{field.label}</label>)}</div>
          <p className="transfer-hint">图片嵌入导出文件；缺失图片显示为空。只导出所选字段。</p>
        </section>
      </div>}
      <footer className="dialog-footer">
        {error && <p className="form-error" role="alert">{error}</p>}
        {preview ? <button className="button" disabled={busy} onClick={() => { setPreview(null); setError(null) }}>返回修改</button> : <button className="button" disabled={busy} onClick={onClose}>取消</button>}
        <button className="button primary" disabled={busy || (preview ? !previewReady || format === 'pdf' && !pdfOptionsValid : !goods || selected.size === 0 || fields.length === 0)} onClick={() => void (preview ? save() : prepare())}>
          {busy ? '正在处理…' : preview ? `确认导出 ${format === 'xlsx' ? 'Excel' : 'PDF'}` : '预览导出数据'}</button>
      </footer>
    </div>
  </dialog>
}
