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
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean; onImage: boolean } | null>(null)
  const scaleRef = useRef(1)
  const offsetRef = useRef({ x: 0, y: 0 })
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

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
    function handleKeydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeydown)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handleKeydown)
      document.body.style.overflow = ''
    }
  }, [onClose])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    function handleWheel(event: WheelEvent) {
      event.preventDefault()
      const rect = stage!.getBoundingClientRect()
      const cx = event.clientX - (rect.left + rect.width / 2)
      const cy = event.clientY - (rect.top + rect.height / 2)
      zoomTo(scaleRef.current * (event.deltaY < 0 ? 1.2 : 1 / 1.2), cx, cy)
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
        onPointerCancel={handlePointerUp}
      >
        <img
          src={url}
          alt={alt}
          draggable={false}
          onDoubleClick={handleDoubleClick}
          style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
        />
      </div>
      <div className="image-viewer-toolbar">
        <button type="button" className="icon-button" aria-label="缩小" disabled={scale <= MIN_SCALE} onClick={() => zoomTo(scaleRef.current / 1.25)}>
          <Icon name="minus" />
        </button>
        <span className="image-viewer-scale" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" className="icon-button" aria-label="放大" disabled={scale >= MAX_SCALE} onClick={() => zoomTo(scaleRef.current * 1.25)}>
          <Icon name="plus" />
        </button>
        <button type="button" className="link-button" disabled={scale === MIN_SCALE} onClick={() => zoomTo(MIN_SCALE)}>
          重置
        </button>
        <button type="button" className="icon-button" aria-label="关闭大图预览" onClick={onClose}>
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
