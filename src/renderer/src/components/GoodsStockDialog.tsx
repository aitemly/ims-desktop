import { useEffect, useRef, useState, type FormEvent } from 'react'
import { cartonsForStock, type Goods } from '../../../shared/goods'
import { ColorSwatch, GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'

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
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [stocks, setStocks] = useState<StockDraft[]>(() =>
    goods.colors.map((color) => ({ id: color.id, value: String(color.stock) }))
  )
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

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
      if (saving) return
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
  }, [saving])

  const parsed = stocks.map((draft) => parseStock(draft.value))
  const valid = parsed.every((stock) => stock !== null)
  const total = valid ? (parsed as number[]).reduce((sum, stock) => sum + stock, 0) : null

  function updateStock(id: number, value: string) {
    setStocks((current) => current.map((draft) => (draft.id === id ? { ...draft, value } : draft)))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!valid) {
      setError('库存必须为有效的非负整数')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await window.goodsApi.updateStock(
        goods.id,
        stocks.map((draft, index) => ({ id: draft.id, stock: parsed[index] as number }))
      )
      if (result.ok) {
        onSaved()
      } else {
        setError(result.message)
      }
    } catch (cause) {
      console.error('Failed to update stock:', cause)
      setError('保存失败，请重试')
    } finally {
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
        if (!saving) {
          onClose()
        }
      }}
    >
      <form onSubmit={handleSubmit}>
        <header className="dialog-header stock-dialog-header">
          <GoodsThumb url={goods.imageUrl} alt={`${goods.articleNumber} ${goods.name}`} className="small" />
          <div className="stock-goods-info">
            <h2 id="stock-dialog-title">库存管理</h2>
            <p id="stock-dialog-description">
              <span className="mono">{goods.articleNumber}</span>{goods.name ? ` · ${goods.name}` : ''}
            </p>
          </div>
          <span className="stock-total">
            总库存 <strong>{total === null ? '—' : total.toLocaleString('zh-CN')}</strong>
          </span>
          <button type="button" className="icon-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>
            <Icon name="close" />
          </button>
        </header>

        <div className="stock-body">
          <p className="form-help">包装容量：{goods.capacity ? `${goods.capacity} 个/箱` : '未设置'} · 所需箱数：<strong aria-label="库存所需箱数">{total === null ? '—' : cartonsForStock(total, goods.capacity) ?? '—'}</strong> 箱（按总库存向上取整）</p>
          {goods.colors.map((color, index) => (
            <div key={color.id} className="stock-row">
              <span className="color-label">
                <ColorSwatch name={color.colorName || color.code} hex={color.colorHex} imageUrl={color.imageUrl} />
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
                  value={stocks[index]?.value ?? ''}
                  onChange={(event) => updateStock(color.id, event.target.value)}
                  required
                />
              </label>
            </div>
          ))}
        </div>

        <footer className="dialog-footer">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? '保存中…' : <><Icon name="check" /> 保存库存</>}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
