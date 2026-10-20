import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'

interface GoodsContextMenuProps {
  x: number
  y: number
  count: number
  onClose: () => void
  onDelete: () => void
}

export function GoodsContextMenu({ x, y, count, onClose, onDelete }: GoodsContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current!
    const previous = document.activeElement
    const bounds = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - bounds.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - bounds.height - 8))}px`
    menu.querySelector('button')?.focus({ preventScroll: true })
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.contains(event.target)) onClose()
    }
    function keydown(event: KeyboardEvent) {
      if (['Escape', 'Tab'].includes(event.key)) onClose()
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) event.preventDefault()
    }
    function scroll(event: Event) { if (event.target instanceof Node && !menu.contains(event.target)) onClose() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', keydown)
    document.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', keydown)
      document.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
      if (menu.contains(document.activeElement) && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [x, y, onClose])

  return createPortal(
    <div ref={ref} role="menu" aria-label="货品批量操作" className="goods-context-menu" style={{ left: x, top: y }}>
      <p>已选择 {count} 件货品</p>
      <button type="button" role="menuitem" className="danger" onClick={onDelete}>
        <Icon name="trash" />删除所选货品（{count}）
      </button>
    </div>, document.body
  )
}
