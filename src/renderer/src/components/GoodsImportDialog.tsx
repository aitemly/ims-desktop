import { useEffect, useRef, useState } from 'react'
import { IMPORT_FIELDS, type ImportPreview } from '../../../shared/goods-transfer'
import { Icon } from './Icon'

interface Props { onClose: () => void; onImported: (count: number) => void }

export function GoodsImportDialog({ onClose, onImported }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [limit, setLimit] = useState(100)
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
      else onImported(result.value.goodsCount)
    } catch { setError('导入失败，请重试') } finally { setBusy(false) }
  }

  return <dialog ref={ref} className="goods-dialog transfer-dialog" aria-labelledby="import-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}>
    <div className="transfer-layout">
      <header className="dialog-header"><span className="stat-icon green"><Icon name="upload" /></span>
        <div><h2 id="import-title">批量导入货品</h2><p>下载模板 → 填写 Excel → 预览校验 → 确认导入</p></div>
        <button className="icon-button" aria-label="关闭导入弹窗" onClick={onClose} disabled={busy}><Icon name="close" /></button></header>
      <div className="import-body">
        <div className="import-instructions"><h3>用一份 Excel，批量建立货品档案</h3>
          <p>一行填写一种颜色，同一货号的多种颜色分行填写。必填货号、颜色编码和 #RRGGBB 色值。</p>
          <p>仅新增货品，现有货号或颜色编码会报错。图片请在导入后编辑上传。支持 .xlsx，每次最多 10000 行、20 MB。</p>
          <button className="button" disabled={busy} onClick={() => void template()}><Icon name="download" />下载 Excel 模板</button>
          <button className="button primary" disabled={busy} onClick={() => void chooseFile()}><Icon name="upload" />{busy ? '正在处理…' : preview ? '重新选择文件' : '选择 Excel 文件'}</button>
        </div>
        {notice && <p className="transfer-summary" role="status">{notice}</p>}
        {preview && <>
          <p className="transfer-summary">{preview.fileName} · {preview.goodsCount} 件货品 · {preview.colorCount} 种颜色
            {preview.issues.length === 0 ? ' · 校验通过，确认后整批导入' : ` · ${preview.issues.length} 处错误，请修正文件后重新选择`}</p>
          {preview.issues.length > 0 && <ul className="import-issues" role="alert">{preview.issues.map((issue, index) =>
            <li key={index}>{issue.row > 0 ? `第 ${issue.row} 行：` : ''}{issue.message}</li>)}</ul>}
          <div className="import-table-wrap"><table className="transfer-import-table" aria-label="导入数据预览"><thead><tr>{IMPORT_FIELDS.map((field) => <th key={field.key}>{field.label}</th>)}</tr></thead>
            <tbody>{preview.rows.slice(0, limit).map((row, index) => <tr key={index}>{row.map((value, column) => <td key={column}>{String(value)}</td>)}</tr>)}</tbody></table></div>
          {preview.rows.length > limit && <button className="button" onClick={() => setLimit((value) => value + 100)}>加载更多预览（已显示 {limit} / {preview.rows.length} 行）</button>}
        </>}
      </div>
      <footer className="dialog-footer">{error && <p className="form-error" role="alert">{error}</p>}
        <button className="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy || !preview?.token || preview.issues.length > 0} onClick={() => void confirm()}>{busy ? '正在处理…' : `确认导入${preview?.token ? ` ${preview.goodsCount} 件货品` : ''}`}</button>
      </footer>
    </div>
  </dialog>
}
