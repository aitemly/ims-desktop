import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import { showImageViewer } from './ImageViewer'

const HOVER_PREVIEW_SIZE = 280
const HOVER_PREVIEW_DELAY = 750

function hoverPreviewStyle(rect: DOMRect): CSSProperties {
  const gap = 12
  const size = HOVER_PREVIEW_SIZE
  let left = rect.right + gap
  if (left + size > window.innerWidth - 8) {
    left = rect.left - size - gap
  }
  left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - size - 8))
  const top = Math.min(
    Math.max(8, rect.top + rect.height / 2 - size / 2),
    Math.max(8, window.innerHeight - size - 8)
  )
  return { width: size, height: size, left, top }
}

function HoverPreview({ url, rect }: { url: string; rect: DOMRect }) {
  // 卡片悬停时存在 transform，会改变 fixed 定位的包含块，因此预览挂到 body 下
  return createPortal(
    <div className="image-hover-preview" style={hoverPreviewStyle(rect)}>
      <img src={url} alt="" />
    </div>,
    document.body
  )
}

function useZoomable(url: string | null, alt: string, zoomable: boolean, keyboard: boolean) {
  const [previewRect, setPreviewRect] = useState<DOMRect | null>(null)
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 卸载时清理未触发的预览定时器
  useEffect(() => () => {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current)
    }
  }, [])

  if (!zoomable || !url) {
    return { handlers: {}, preview: null }
  }

  function cancelPreview() {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    setPreviewRect(null)
  }

  const viewerUrl = url
  function openViewer() {
    cancelPreview()
    showImageViewer(viewerUrl, alt)
  }

  return {
    handlers: {
      onMouseEnter: (event: React.MouseEvent<HTMLElement>) => {
        // 延迟显示，鼠标快速划过时不会闪现预览；触发时重新定位，避免滚动后错位
        const target = event.currentTarget
        previewTimerRef.current = setTimeout(() => {
          previewTimerRef.current = null
          setPreviewRect(target.getBoundingClientRect())
        }, HOVER_PREVIEW_DELAY)
      },
      onMouseLeave: cancelPreview,
      onClick: (event: React.MouseEvent) => {
        event.stopPropagation()
        openViewer()
      },
      ...(keyboard ? {
        tabIndex: 0,
        role: 'button',
        'aria-label': `放大查看 ${alt}`,
        onKeyDown: (event: React.KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          event.stopPropagation()
          openViewer()
        }
      } : {})
    },
    preview: previewRect ? <HoverPreview url={url} rect={previewRect} /> : null
  }
}

interface GoodsThumbProps {
  url: string | null
  alt: string
  className?: string
  zoomable?: boolean
}

export function GoodsThumb({ url, alt, className = '', zoomable = false }: GoodsThumbProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const effectiveUrl = url && failedUrl !== url ? url : null
  const { handlers, preview } = useZoomable(effectiveUrl, alt, zoomable, true)

  if (!effectiveUrl) {
    return (
      <div className={`goods-thumb placeholder ${className}`} role="img" aria-label={`${alt}，暂无图片`}>
        <Icon name="image" />
        <span>暂无图片</span>
      </div>
    )
  }
  return (
    <>
      <img
        className={`goods-thumb ${className}${zoomable ? ' zoomable' : ''}`}
        src={effectiveUrl}
        alt={alt}
        loading="lazy"
        onError={() => setFailedUrl(effectiveUrl)}
        {...handlers}
      />
      {preview}
    </>
  )
}

interface ColorSwatchProps {
  name: string
  hex: string
  imageUrl?: string | null
  zoomable?: boolean
}

export function ColorSwatch({ name, hex, imageUrl, zoomable = false }: ColorSwatchProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const effectiveUrl = imageUrl && imageUrl !== failedUrl ? imageUrl : null
  const { handlers, preview } = useZoomable(effectiveUrl, name, zoomable, false)

  if (effectiveUrl) {
    return (
      <>
        <img
          className={`color-swatch image${zoomable ? ' zoomable' : ''}`}
          src={effectiveUrl}
          alt={`${name}图片色样`}
          title={`${name} · 图片色样`}
          loading="lazy"
          onError={() => setFailedUrl(effectiveUrl)}
          {...handlers}
        />
        {preview}
      </>
    )
  }
  return <span className="color-swatch" role="img" aria-label={`${name} ${hex}`} style={{ backgroundColor: hex }} title={`${name} ${hex}`} />
}
