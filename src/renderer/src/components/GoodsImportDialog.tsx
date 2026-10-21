import { useEffect, useRef, useState } from 'react'
import { IMPORT_FIELDS, importSummaryText, type ImportPreview, type ImportResult } from '../../../shared/goods-transfer'
import { Icon } from './Icon'

interface Props { onClose: () => void; onImported: (result: ImportResult) => void }

const ACTION_LABELS = { 'create-goods': '新增货品', 'create-color': '新增颜色', update: '更新', unchanged: '未变化（跳过）', invalid: '校验未通过' }
function displayValue(value: string | number): string { return value === '' ? '（空）' : String(value) }

export function GoodsImportDialog({ onClose, onImported }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [limit, setLimit] = useState(100)
  const affectedGoods = preview ? preview.summary.createdGoodsCount + preview.summary.updatedGoodsCount : 0
  useEffect(() => { ref.current?.showModal() }, [])

  async function template() {
    setBusy(true); setError(null); setNotice(null)
    try {
      const result = await window.goodsTransferApi.importTemplate()
      if (!result.ok) setError(result.message)
      else if (!result.value.canceled) setNotice('模板已保存，请填写「货品数据」工作表后选择文件。')
    } catch { setError('保存模板失败，请重试') } finally { setBusy(false) }
  }
  async function chooseFile() {
    setBusy(true); setError(null); setNotice(null)
    try {
      const result = await window.goodsTransferApi.previewImport()
      if (!result.ok) { setPreview(null); setError(result.message) }
      else if (result.value) { setPreview(result.value); setLimit(100) }
    } catch { setPreview(null); setError('读取文件失败，请确认文件为有效的 .xlsx 工作簿') } finally { setBusy(false) }
  }
  async function confirm() {
    if (!preview?.token) return
    setBusy(true); setError(null)
    try {
      const result = await window.goodsTransferApi.confirmImport(preview.token)
      if (!result.ok) setError(result.message)
      else onImported(result.value)
    } catch { setError('导入失败，请重试') } finally { setBusy(false) }
  }

  return <dialog ref={ref} className="goods-dialog transfer-dialog" aria-labelledby="import-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}>
    <div className="transfer-layout">
      <header className="dialog-header"><span className="stat-icon green"><Icon name="upload" /></span>
        <div><h2 id="import-title">批量导入货品</h2><p>下载模板 → 填写 Excel → 预览校验 → 确认导入</p></div>
        <button className="icon-button" aria-label="关闭导入弹窗" onClick={onClose} disabled={busy}><Icon name="close" /></button></header>
      <div className="import-body">
        <div className="import-instructions"><h3>用一份 Excel，批量新增或更新货品</h3>
          <p>一行填写一种颜色，按「货号＋颜色编码」匹配更新，未匹配到的货品或颜色自动新增。新增颜色须填写 #RRGGBB 色值。</p>
          <p>更新时空白字段保留原值，填写 0 可更新为零。保留未导入的颜色和现有图片；同一货号的货品信息须一致。支持 .xlsx，每次最多 10000 行、20 MB。</p>
          <button className="button" disabled={busy} onClick={() => void template()}><Icon name="download" />下载 Excel 模板</button>
          <button className="button primary" disabled={busy} onClick={() => void chooseFile()}><Icon name="upload" />{busy ? '正在处理…' : preview ? '重新选择文件' : '选择 Excel 文件'}</button>
        </div>
        {notice && <p className="transfer-summary" role="status">{notice}</p>}
        {preview && <>
          <p className="transfer-summary">{preview.fileName} · {preview.goodsCount} 件货品 · {preview.colorCount} 种颜色
            {preview.issues.length === 0 ? ' · 校验通过，确认后仅写入有变化的数据' : ` · ${preview.issues.length} 处错误，请修正文件后重新选择`}</p>
          {preview.issues.length === 0 && <p className="transfer-summary" role="status">{importSummaryText(preview.summary)}{affectedGoods === 0 ? ' · 全部数据无变化，无需导入' : ''}</p>}
          {preview.issues.length > 0 && <ul className="import-issues" role="alert">{preview.issues.map((issue, index) =>
            <li key={index}>{issue.row > 0 ? `第 ${issue.row} 行：` : ''}{issue.message}</li>)}</ul>}
          <p className="transfer-hint">更新字段显示「原值 → 新值」；未变化的行将在导入时跳过。</p>
          <div className="import-table-wrap"><table className="transfer-import-table" aria-label="导入数据预览"><thead><tr><th>Excel 行号</th><th>操作</th>{IMPORT_FIELDS.map((field) => <th key={field.key}>{field.label}</th>)}</tr></thead>
            <tbody>{preview.rows.slice(0, limit).map((row) => <tr key={row.row} data-import-action={row.action}>
              <td>{row.row}</td><td><span className={`import-action ${row.action}`}>{ACTION_LABELS[row.action]}</span></td>
              {row.values.map((value, column) => {
                const change = row.changes.find((change) => change.field === IMPORT_FIELDS[column].key)
                return <td key={column} className={change?.before !== null && change ? 'import-changed' : undefined}>
                  {change && change.before !== null ? <><span className="import-old-value">{displayValue(change.before)}</span><span aria-label="更新为" className="import-change-arrow"> → </span><strong>{displayValue(value)}</strong></> : displayValue(value)}
                </td>
              })}
            </tr>)}</tbody></table></div>
          {preview.rows.length > limit && <button className="button" onClick={() => setLimit((value) => value + 100)}>加载更多预览（已显示 {limit} / {preview.rows.length} 行）</button>}
        </>}
      </div>
      <footer className="dialog-footer">{error && <p className="form-error" role="alert">{error}</p>}
        <button className="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy || !preview?.token || preview.issues.length > 0 || affectedGoods === 0} onClick={() => void confirm()}>{busy ? '正在处理…' : preview?.token && affectedGoods === 0 ? '无需导入（全部无变化）' : `确认导入${preview?.token ? ` ${affectedGoods} 件货品` : ''}`}</button>
      </footer>
    </div>
  </dialog>
}
