import { useEffect, useRef, useState, type FormEvent } from 'react'
import { cartonsForStock, type Goods } from '@ims/contracts'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { ConfirmDialog } from './ConfirmDialog'
import { Icon } from './Icon'
import { useSwitchGuard } from './switch-guard'
import { mapSaveError } from '../model/errors.ts'
import { useAdapter } from '../context/adapter'

interface GoodsStockDialogProps {
  goods: Goods
  onClose: () => void
  onSaved: () => void
}

interface StockDraft {
  id: number
  value: string
}

function parseStock(value: string): number | null {
  const text = value.trim()
  if (text === '') return null
  const stock = Number(text)
  return Number.isSafeInteger(stock) && stock >= 0 ? stock : null
}

export function GoodsStockDialog({ goods, onClose, onSaved }: GoodsStockDialogProps) {
  const adapter = useAdapter()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [stocks, setStocks] = useState<StockDraft[]>(() =>
    goods.colors.map((color) => ({ id: color.id, value: String(color.stock) }))
  )
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)

  const dirty = stocks.some((draft) => {
    const color = goods.colors.find((item) => item.id === draft.id)
    return color === undefined || String(color.stock) !== draft.value
  })
  useSwitchGuard(dirty ? `货品「${goods.articleNumber}」的库存弹窗有未保存的修改` : null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => {
      // 直接卸载节点会让焦点落到 body；close() 会把焦点还给触发元素
      if (dialog?.open) dialog.close()
    }
  }, [])

  function requestClose() {
    if (saving) return
    if (dirty) {
      setConfirmingDiscard(true)
      return
    }
    onClose()
  }

  // 撤销：焦点在输入框时交给浏览器原生撤销，否则回退到上一个库存快照
  const snapshotRef = useRef(stocks)
  const undoPastRef = useRef<StockDraft[][]>([])
  const restoringRef = useRef(false)

  useEffect(() => {
    if (restoringRef.current) {
      restoringRef.current = false
    } else {
      undoPastRef.current.push(snapshotRef.current)
      if (undoPastRef.current.length > 100) {
        undoPastRef.current.shift()
      }
    }
    snapshotRef.current = stocks
  }, [stocks])

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z' || event.shiftKey) return
      if (savingRef.current) return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      const previous = undoPastRef.current.pop()
      if (!previous) return
      event.preventDefault()
      restoringRef.current = true
      setStocks(previous)
      setError(null)
    }
    document.addEventListener('keydown', handleKeydown)
    return () => document.removeEventListener('keydown', handleKeydown)
  }, [])

  const parsed = stocks.map((draft) => parseStock(draft.value))
  const total = parsed.every((stock) => stock !== null)
    ? (parsed as number[]).reduce((sum, stock) => sum + stock, 0)
    : null

  function updateStock(id: number, value: string) {
    setStocks((current) => current.map((draft) => (draft.id === id ? { ...draft, value } : draft)))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (parsed.some((stock) => stock === null)) {
      setError('库存必须为有效的非负整数')
      return
    }
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      const result = await adapter.business.goods.updateStock(
        goods.id,
        stocks.map((draft, index) => ({ id: draft.id, stock: parsed[index] as number }))
      )
      if (result.ok) {
        onSaved()
      } else {
        setError(result.message)
      }
    } catch (cause) {
      const mapped = mapSaveError(cause)
      if (mapped.unknownOutcome) console.warn('Remote stock update outcome is unknown; keeping draft for review')
      else console.error('Failed to save stock:', cause)
      setError(mapped.message)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="goods-dialog stock-dialog"
      aria-labelledby="stock-dialog-title"
      aria-describedby="stock-dialog-description"
      onCancel={(event) => {
        event.preventDefault()
        requestClose()
      }}
    >
      <form onSubmit={handleSubmit} noValidate>
        <header className="dialog-header stock-dialog-header">
          <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="small" />
          <div className="stock-goods-info">
            <h2 id="stock-dialog-title">库存管理</h2>
            <p id="stock-dialog-description">
              <span className="mono">{goods.articleNumber}</span>{goods.name ? ` · ${goods.name}` : ''}
            </p>
          </div>
          <span className="stock-total" aria-live="polite">
            总库存 <strong>{total === null ? '—' : total.toLocaleString('zh-CN')}</strong>
          </span>
          <button type="button" className="icon-button" aria-label="关闭弹窗" onClick={requestClose}>
            <Icon name="close" />
          </button>
        </header>

        <div className="stock-body">
          <p className="form-help">包装容量：{goods.capacity ? `${goods.capacity} 个/箱` : '未设置'} · 所需箱数：<strong>{total === null ? '—' : cartonsForStock(total, goods.capacity) ?? '—'}</strong> 箱（按总库存向上取整）</p>
          {goods.colors.length === 0 && (
            <p className="form-help">该货品还没有颜色记录，请先在编辑货品中添加颜色。</p>
          )}
          {goods.colors.map((color, index) => {
            const invalid = parsed[index] === null
            const errorId = `stock-error-${color.id}`
            return (
              <div key={color.id} className="stock-row">
                <span className="color-label">
                  <ColorSwatch name={color.colorName || color.code} hex={color.colorHex} imageUrl={color.imageUrl} zoomable />
                  <span className="stock-color-name">
                    <span className="mono">{color.code}</span>
                    <span className="muted">{color.colorName || '—'}</span>
                  </span>
                </span>
                <label className="field stock-field">
                  <span>库存</span>
                  <input
                    type="number"
                    min="0"
                    max={Number.MAX_SAFE_INTEGER}
                    step="1"
                    aria-label={`${color.colorName || color.code} 库存`}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errorId : undefined}
                    value={stocks[index]?.value ?? ''}
                    onChange={(event) => updateStock(color.id, event.target.value)}
                  />
                  {invalid && <span className="stock-field-error" id={errorId}>请输入非负整数</span>}
                </label>
              </div>
            )
          })}
        </div>

        <footer className="dialog-footer">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={requestClose} disabled={saving}>
            取消
          </button>
          {/* 没有改动时不入撤销栈，因此也不提供保存，避免空保存后再点「撤销」回退更早的操作 */}
          <button type="submit" className="button primary" disabled={saving || !dirty || goods.colors.length === 0} aria-busy={saving}>
            {saving ? <><span className="loading-spinner" aria-hidden="true" /> 保存中…</> : <><Icon name="check" /> 保存库存</>}
          </button>
        </footer>
      </form>
      {confirmingDiscard && (
        <ConfirmDialog
          title="放弃修改"
          message="已输入的库存修改尚未保存，确定放弃吗？"
          confirmLabel="放弃修改"
          danger
          onConfirm={() => {
            setConfirmingDiscard(false)
            onClose()
          }}
          onClose={() => setConfirmingDiscard(false)}
        />
      )}
    </dialog>
  )
}
