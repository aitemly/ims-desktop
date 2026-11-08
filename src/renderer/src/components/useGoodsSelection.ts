import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import type { Goods } from '../../../shared/goods'

const TEXT_INPUT = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
// Image clicks must reach the viewer instead of being retargeted by table pointer capture.
const INTERACTIVE = `button, a, img.zoomable, ${TEXT_INPUT}`
const GOODS_ROW = '[data-goods-id], [data-goods-owner-id]'

export interface GoodsMenuState {
  x: number
  y: number
  /** Row that opened the menu, so focus can be handed back when it closes. */
  trigger: HTMLElement | null
}

export function useGoodsSelection(goods: Goods[], disabled: boolean, selectionKey?: string) {
  const tableRef = useRef<HTMLTableElement>(null)
  const anchorRef = useRef(0)
  const activeRowRef = useRef<HTMLElement | null>(null)
  const startAnimationRef = useRef<() => void>(() => {})
  const updateDragRef = useRef<(scroll: boolean) => void>(() => {})
  const dragRef = useRef<{
    pointerId: number; start: number; startY: number; y: number; moved: boolean; base: Set<number>; subtract: boolean
  } | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  const [menu, setMenu] = useState<GoodsMenuState | null>(null)
  const menuRef = useRef<GoodsMenuState | null>(null)

  useEffect(() => {
    menuRef.current = menu
  }, [menu])

  useEffect(() => {
    dragRef.current = null
    anchorRef.current = 0
    activeRowRef.current = null
    setSelected(new Set())
    setMenu(null)
  }, [selectionKey])

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (disabled || document.querySelector('dialog[open], [aria-modal="true"]')) return
      if (event.target instanceof Element && event.target.closest(TEXT_INPUT)) return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        setSelected(new Set(goods.map((item) => item.id)))
      } else if (event.key === 'Escape') {
        // The open context menu owns Escape so it can hand focus back to its row.
        if (menuRef.current) return
        dragRef.current = null
        setMenu(null)
        setSelected(new Set())
      }
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [goods, disabled])

  // Pointer capture keeps the gesture alive outside the table. Scrolling at its
  // viewport edges lets a single drag reach rows below the visible area.
  useEffect(() => {
    let frame = 0
    const table = tableRef.current
    function stop() { dragRef.current = null }
    function updateDrag(scroll: boolean) {
      const drag = dragRef.current
      if (!drag) return
      const content = table?.closest('.catalog-content')
      if (drag && table && content) {
        const bounds = content.getBoundingClientRect()
        const headerBottom = table.tHead?.rows[0]?.cells[0]?.getBoundingClientRect().bottom ?? bounds.top
        const top = Math.max(bounds.top, headerBottom)
        const y = Math.max(top, Math.min(bounds.bottom - 1, drag.y))
        const delta = drag.y < top + 28 ? -12 : drag.y > bounds.bottom - 28 ? 12 : 0
        if (scroll && delta) content.scrollTop += delta
        const rows = [...table.querySelectorAll<HTMLTableRowElement>('[data-goods-id]')]
        let end = 0
        for (let index = 0; index < rows.length; index++) {
          if (rows[index].getBoundingClientRect().top <= y) end = index
        }
        const next = new Set(drag.base)
        for (let index = Math.min(drag.start, end); index <= Math.max(drag.start, end); index++) {
          if (drag.subtract) next.delete(goods[index].id)
          else next.add(goods[index].id)
        }
        setSelected((current) => current.size === next.size && [...next].every((id) => current.has(id)) ? current : next)
      }
    }
    updateDragRef.current = updateDrag
    function tick() {
      if (!dragRef.current) return
      updateDrag(true)
      frame = requestAnimationFrame(tick)
    }
    startAnimationRef.current = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(tick)
    }
    window.addEventListener('blur', stop)
    return () => {
      cancelAnimationFrame(frame)
      stop()
      window.removeEventListener('blur', stop)
    }
  }, [goods])

  function toggleSelection(id: number) {
    if (disabled) return
    setSelected((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
    const index = goods.findIndex((item) => item.id === id)
    if (index >= 0) anchorRef.current = index
  }

  function toggleAll() {
    if (disabled) return
    setSelected((current) => current.size === goods.length ? new Set() : new Set(goods.map((item) => item.id)))
  }

  function pointerDown(event: ReactPointerEvent<HTMLTableElement>) {
    if (disabled || event.button !== 0 || (event.ctrlKey && !event.metaKey && navigator.platform.includes('Mac'))) return
    if (!(event.target instanceof Element) || event.target.closest(INTERACTIVE)) return
    const row = event.target.closest<HTMLTableRowElement>(GOODS_ROW)
    if (!row) return
    event.preventDefault()
    setMenu(null)
    tableRef.current?.focus({ preventScroll: true })
    const index = goods.findIndex((item) => item.id === Number(row.dataset.goodsId ?? row.dataset.goodsOwnerId))
    const start = event.shiftKey ? anchorRef.current : index
    const additive = event.metaKey || event.ctrlKey
    const base = new Set(additive ? selected : [])
    const subtract = additive && !event.shiftKey && selected.has(goods[index].id)
    const next = new Set(base)
    for (let i = Math.min(start, index); i <= Math.max(start, index); i++) {
      if (subtract) next.delete(goods[i].id)
      else next.add(goods[i].id)
    }
    setSelected(next)
    if (!event.shiftKey) anchorRef.current = index
    activeRowRef.current = row
    dragRef.current = { pointerId: event.pointerId, start, startY: event.clientY, y: event.clientY, moved: false, base, subtract }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  return {
    tableRef, selected, menu, setMenu, toggleSelection, toggleAll,
    tableEvents: {
      onPointerDown: pointerDown,
      onFocus(event: React.FocusEvent<HTMLTableElement>) {
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>(GOODS_ROW) : null
        if (row) activeRowRef.current = row
      },
      onKeyDown(event: ReactKeyboardEvent<HTMLTableElement>) {
        if (disabled) return
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
        const target = event.target instanceof Element ? event.target.closest<HTMLElement>(GOODS_ROW) : null
        // Fall back to the last active row only while the focus sits in the
        // table body, so the header shortcuts are not hijacked.
        const inBody = event.target instanceof Element && event.target.closest('tbody') !== null
        const row = target ?? (inBody ? activeRowRef.current : null)
        if (!row) return
        const id = Number(row.dataset.goodsId ?? row.dataset.goodsOwnerId)
        if (!Number.isFinite(id)) return
        event.preventDefault()
        dragRef.current = null
        if (!selected.has(id)) {
          setSelected(new Set([id]))
          anchorRef.current = goods.findIndex((item) => item.id === id)
        }
        const bounds = row.getBoundingClientRect()
        setMenu({ x: bounds.left + 24, y: bounds.bottom - 8, trigger: row })
      },
      onPointerMove(event: ReactPointerEvent<HTMLTableElement>) {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        drag.y = event.clientY
        if (!drag.moved && Math.abs(drag.y - drag.startY) < 4) return
        if (!drag.moved) {
          drag.moved = true
          startAnimationRef.current()
        }
        updateDragRef.current(false)
      },
      onPointerUp(event: ReactPointerEvent<HTMLTableElement>) {
        if (dragRef.current?.moved) {
          dragRef.current.y = event.clientY
          updateDragRef.current(false)
        }
        dragRef.current = null
      },
      onPointerCancel() { dragRef.current = null },
      onLostPointerCapture() { dragRef.current = null },
      onContextMenu(event: React.MouseEvent<HTMLTableElement>) {
        if (disabled || !(event.target instanceof Element)) return
        const row = event.target.closest<HTMLTableRowElement>(GOODS_ROW)
        const id = row ? Number(row.dataset.goodsId ?? row.dataset.goodsOwnerId) : null
        if (id === null && selected.size === 0) return
        event.preventDefault()
        dragRef.current = null
        if (id !== null && !selected.has(id)) {
          setSelected(new Set([id]))
          anchorRef.current = goods.findIndex((item) => item.id === id)
        }
        if (row) activeRowRef.current = row
        setMenu({ x: event.clientX, y: event.clientY, trigger: row ?? activeRowRef.current })
      }
    }
  }
}
