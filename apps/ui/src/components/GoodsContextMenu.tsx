import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'

interface GoodsContextMenuProps {
  x: number
  y: number
  count: number
  /** Row that opened the menu; focus returns to it when the menu closes. */
  trigger?: HTMLElement | null
  onClose: () => void
  onDelete: () => void
}

export function GoodsContextMenu({ x, y, count, trigger = null, onClose, onDelete }: GoodsContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const menu = ref.current!
    const bounds = menu.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - bounds.width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - bounds.height - 8))}px`

    const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    function focusItem(index: number) {
      const list = items()
      if (list.length === 0) return
      const target = list[(index + list.length) % list.length]
      for (const item of list) item.tabIndex = item === target ? 0 : -1
      target.focus({ preventScroll: true })
    }
    focusItem(0)

    // Tab must not be hijacked: the browser moves focus on by itself, so the
    // menu must not pull focus back to its trigger.
    let restoreFocus = true

    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.contains(event.target)) onClose()
    }
    function scroll(event: Event) {
      // Scrolling inside the menu must not close it; only outside scrolls do.
      if (event.target instanceof Node && !menu.contains(event.target)) onClose()
    }
    function keydown(event: KeyboardEvent) {
      const list = items()
      const current = list.indexOf(document.activeElement as HTMLButtonElement)
      switch (event.key) {
        case 'Escape':
          event.preventDefault()
          onClose()
          break
        case 'ArrowDown':
          event.preventDefault()
          focusItem(current + 1)
          break
        case 'ArrowUp':
          event.preventDefault()
          focusItem(current - 1)
          break
        case 'Home':
          event.preventDefault()
          focusItem(0)
          break
        case 'End':
          event.preventDefault()
          focusItem(list.length - 1)
          break
        case 'Tab':
          restoreFocus = false
          onClose()
          break
        default:
          break
      }
    }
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
      if (restoreFocus && trigger && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [x, y, onClose, trigger])

  return createPortal(
    <div ref={ref} className="goods-context-menu" style={{ left: x, top: y }}>
      <p role="status">已选择 {count} 件货品</p>
      <div role="menu" aria-label={`货品批量操作，已选择 ${count} 件货品`}>
        <button type="button" role="menuitem" className="danger" tabIndex={-1} onClick={onDelete}>
          <Icon name="trash" />删除所选货品（{count}）
        </button>
      </div>
    </div>, document.body
  )
}
