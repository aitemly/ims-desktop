import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

const MIN_THUMB = 28
const HIDE_DELAY = 900

// 悬浮滚动条：原生滚动条隐藏后由 thumb 指示位置。直接操作 DOM 样式，
// 避免滚动事件引发 React 重渲染。
export function useOverlayScrollbar(scrollRef: RefObject<HTMLDivElement | null>) {
  const thumbRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const scroll = scrollRef.current
    const thumb = thumbRef.current
    if (!scroll || !thumb) return

    let hideTimer = 0
    let drag: { pointerId: number; startY: number; startScroll: number } | null = null

    const scrollable = () => scroll.scrollHeight > scroll.clientHeight + 1

    const update = () => {
      const { clientHeight, scrollHeight, scrollTop } = scroll
      if (scrollHeight <= clientHeight + 1) {
        thumb.classList.remove('visible')
        thumb.style.height = ''
        thumb.style.transform = ''
        return
      }
      const height = Math.max(MIN_THUMB, Math.round((clientHeight * clientHeight) / scrollHeight))
      const top = Math.max(0, Math.round((scrollTop / (scrollHeight - clientHeight)) * (clientHeight - height)))
      thumb.style.height = `${height}px`
      thumb.style.transform = `translateY(${top}px)`
    }

    const scheduleHide = () => {
      window.clearTimeout(hideTimer)
      hideTimer = window.setTimeout(() => { if (!drag) thumb.classList.remove('visible') }, HIDE_DELAY)
    }

    const show = () => {
      if (!scrollable()) return
      thumb.classList.add('visible')
      window.clearTimeout(hideTimer)
    }

    const onScroll = () => {
      update()
      show()
      scheduleHide()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !scrollable()) return
      event.preventDefault()
      event.stopPropagation()
      drag = { pointerId: event.pointerId, startY: event.clientY, startScroll: scroll.scrollTop }
      thumb.setPointerCapture(event.pointerId)
      thumb.classList.add('visible', 'dragging')
      window.clearTimeout(hideTimer)
    }

    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      const { clientHeight, scrollHeight } = scroll
      const thumbHeight = Math.max(MIN_THUMB, Math.round((clientHeight * clientHeight) / scrollHeight))
      const ratio = (scrollHeight - clientHeight) / Math.max(1, clientHeight - thumbHeight)
      scroll.scrollTop = drag.startScroll + (event.clientY - drag.startY) * ratio
    }

    const onPointerUp = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      drag = null
      thumb.classList.remove('dragging')
      scheduleHide()
    }

    const observer = new ResizeObserver(update)
    observer.observe(scroll)
    // 内容高度变化（翻页、加载更多、图片撑开）不一定改变容器尺寸，一并观察内容节点
    if (scroll.firstElementChild instanceof HTMLElement) observer.observe(scroll.firstElementChild)
    update()

    const onFocusIn = () => { show(); scheduleHide() }

    scroll.addEventListener('scroll', onScroll, { passive: true })
    scroll.addEventListener('pointerenter', show)
    scroll.addEventListener('pointerleave', scheduleHide)
    scroll.addEventListener('focusin', onFocusIn)
    thumb.addEventListener('pointerdown', onPointerDown)
    thumb.addEventListener('pointermove', onPointerMove)
    thumb.addEventListener('pointerup', onPointerUp)
    thumb.addEventListener('pointercancel', onPointerUp)

    return () => {
      observer.disconnect()
      window.clearTimeout(hideTimer)
      scroll.removeEventListener('scroll', onScroll)
      scroll.removeEventListener('pointerenter', show)
      scroll.removeEventListener('pointerleave', scheduleHide)
      scroll.removeEventListener('focusin', onFocusIn)
      thumb.removeEventListener('pointerdown', onPointerDown)
      thumb.removeEventListener('pointermove', onPointerMove)
      thumb.removeEventListener('pointerup', onPointerUp)
      thumb.removeEventListener('pointercancel', onPointerUp)
    }
  }, [scrollRef])

  return thumbRef
}
