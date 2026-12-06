import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

interface ViewerRequest {
  url: string
  alt: string
}

type ViewerListener = (request: ViewerRequest) => void
let viewerListener: ViewerListener | null = null

export function showImageViewer(url: string, alt: string): void {
  viewerListener?.({ url, alt })
}

const MIN_SCALE = 1
const MAX_SCALE = 8

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

interface ImageViewerProps {
  url: string
  alt: string
  onClose: () => void
}

function ImageViewer({ url, alt, onClose }: ImageViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean; onImage: boolean } | null>(null)
  const scaleRef = useRef(1)
  const offsetRef = useRef({ x: 0, y: 0 })
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [failed, setFailed] = useState(false)

  // cx/cy 是相对舞台中心的光标坐标，缩放时保持光标下的图像位置不动
  const zoomTo = useCallback((nextScale: number, cx = 0, cy = 0) => {
    const next = clampScale(nextScale)
    const current = scaleRef.current
    const origin = offsetRef.current
    const ratio = next / current
    scaleRef.current = next
    offsetRef.current = next === MIN_SCALE
      ? { x: 0, y: 0 }
      : { x: cx - (cx - origin.x) * ratio, y: cy - (cy - origin.y) * ratio }
    setScale(scaleRef.current)
    setOffset(offsetRef.current)
  }, [])

  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeButtonRef.current?.focus()
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
      trigger?.focus()
    }
  }, [])

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'Tab') {
        // 焦点陷阱：仅在工具栏可用按钮间循环。焦点落在工具栏之外（例如点击舞台后回到 body）时
        // 也要接住 Tab，否则会移到底层页面；禁用按钮不参与循环。
        const toolbar = toolbarRef.current
        const buttons = toolbar
          ? Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).filter((button) => !button.disabled)
          : []
        if (buttons.length === 0) return
        const first = buttons[0]
        const last = buttons[buttons.length - 1]
        const active = document.activeElement
        const inside = active instanceof Node && toolbar?.contains(active) === true
        if (!inside) {
          event.preventDefault()
          ;(event.shiftKey ? last : first).focus()
        } else if (event.shiftKey && active === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault()
          first.focus()
        }
        return
      }
      // 方向键平移放大后的图片
      if (scaleRef.current <= MIN_SCALE) return
      const step = 40
      const delta = {
        ArrowUp: { x: 0, y: step },
        ArrowDown: { x: 0, y: -step },
        ArrowLeft: { x: step, y: 0 },
        ArrowRight: { x: -step, y: 0 }
      }[event.key]
      if (!delta) return
      const target = event.target
      if (target instanceof HTMLButtonElement) return
      event.preventDefault()
      offsetRef.current = { x: offsetRef.current.x + delta.x, y: offsetRef.current.y + delta.y }
      setOffset(offsetRef.current)
    }
    document.addEventListener('keydown', handleKeydown)
    return () => document.removeEventListener('keydown', handleKeydown)
  }, [onClose])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    function handleWheel(event: WheelEvent) {
      const next = clampScale(scaleRef.current * (event.deltaY < 0 ? 1.2 : 1 / 1.2))
      // 已达缩放边界时放行滚轮，避免吞掉底层列表的滚动
      if (next === scaleRef.current) return
      event.preventDefault()
      const rect = stage!.getBoundingClientRect()
      const cx = event.clientX - (rect.left + rect.width / 2)
      const cy = event.clientY - (rect.top + rect.height / 2)
      zoomTo(next, cx, cy)
    }
    stage.addEventListener('wheel', handleWheel, { passive: false })
    return () => stage.removeEventListener('wheel', handleWheel)
  }, [zoomTo])

  function stagePoint(event: React.PointerEvent | React.MouseEvent): { cx: number; cy: number } {
    const rect = stageRef.current!.getBoundingClientRect()
    return {
      cx: event.clientX - (rect.left + rect.width / 2),
      cy: event.clientY - (rect.top + rect.height / 2)
    }
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offsetRef.current.x,
      originY: offsetRef.current.y,
      moved: false,
      onImage: event.target instanceof HTMLImageElement
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    drag.moved = true
    setDragging(true)
    if (scaleRef.current > MIN_SCALE) {
      offsetRef.current = { x: drag.originX + dx, y: drag.originY + dy }
      setOffset(offsetRef.current)
    }
  }

  function handlePointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    dragRef.current = null
    setDragging(false)
    if (!drag || drag.pointerId !== event.pointerId) return
    // 未拖动的空白处点击关闭查看器；点击图片本身不关闭，留给双击缩放
    if (!drag.moved && !drag.onImage) {
      onClose()
    }
  }

  // 指针被系统取消（手势接管等）只结束拖动，不按「点击空白」关闭
  function handlePointerCancel() {
    dragRef.current = null
    setDragging(false)
  }

  function handleDoubleClick(event: React.MouseEvent) {
    const { cx, cy } = stagePoint(event)
    zoomTo(scaleRef.current === MIN_SCALE ? 2.5 : MIN_SCALE, cx, cy)
  }

  return (
    <div className="image-viewer-overlay" role="dialog" aria-modal="true" aria-label={`${alt} 大图预览`}>
      <div
        ref={stageRef}
        className={`image-viewer-stage${dragging ? ' dragging' : ''}${scale > MIN_SCALE ? ' zoomed' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        {failed ? (
          <p className="muted" role="status">图片加载失败</p>
        ) : (
          <img
            src={url}
            alt={alt}
            draggable={false}
            onDoubleClick={handleDoubleClick}
            onError={() => setFailed(true)}
            style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
          />
        )}
      </div>
      <div ref={toolbarRef} className="image-viewer-toolbar">
        <button type="button" className="icon-button" aria-label="缩小" disabled={scale <= MIN_SCALE} onClick={() => zoomTo(scaleRef.current / 1.25)}>
          <Icon name="minus" />
        </button>
        <span className="image-viewer-scale" aria-live="off">{Math.round(scale * 100)}%</span>
        <button type="button" className="icon-button" aria-label="放大" disabled={scale >= MAX_SCALE} onClick={() => zoomTo(scaleRef.current * 1.25)}>
          <Icon name="plus" />
        </button>
        <button type="button" className="link-button" disabled={scale === MIN_SCALE} onClick={() => zoomTo(MIN_SCALE)}>
          重置
        </button>
        <button ref={closeButtonRef} type="button" className="icon-button" aria-label="关闭大图预览" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
    </div>
  )
}

export function ImageViewerHost() {
  const [request, setRequest] = useState<ViewerRequest | null>(null)

  useEffect(() => {
    viewerListener = setRequest
    return () => {
      viewerListener = null
    }
  }, [])

  if (!request) return null
  return <ImageViewer key={request.url} url={request.url} alt={request.alt} onClose={() => setRequest(null)} />
}
