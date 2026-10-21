import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { Goods } from '../../../shared/goods'

const TEXT_INPUT = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
// Image clicks must reach the viewer instead of being retargeted by table pointer capture.
const INTERACTIVE = `button, a, img.zoomable, ${TEXT_INPUT}`
const GOODS_ROW = '[data-goods-id], [data-goods-owner-id]'

export function useGoodsSelection(goods: Goods[], disabled: boolean, selectionKey?: string) {
  const tableRef = useRef<HTMLTableElement>(null)
  const anchorRef = useRef(0)
  const startAnimationRef = useRef<() => void>(() => {})
  const updateDragRef = useRef<(scroll: boolean) => void>(() => {})
  const dragRef = useRef<{
    pointerId: number; start: number; startY: number; y: number; moved: boolean; base: Set<number>; subtract: boolean
  } | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => {
    dragRef.current = null
    anchorRef.current = 0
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
    dragRef.current = { pointerId: event.pointerId, start, startY: event.clientY, y: event.clientY, moved: false, base, subtract }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  return {
    tableRef, selected, menu, setMenu,
    tableEvents: {
      onPointerDown: pointerDown,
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
        setMenu({ x: event.clientX, y: event.clientY })
      }
    }
  }
}
