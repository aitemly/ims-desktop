import { useState } from 'react'
import { Icon } from './Icon'

interface GoodsThumbProps {
  url: string | null
  alt: string
  className?: string
}

export function GoodsThumb({ url, alt, className = '' }: GoodsThumbProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (!url || failedUrl === url) {
    return (
      <div className={`goods-thumb placeholder ${className}`} role="img" aria-label={`${alt}，暂无图片`}>
        <Icon name="image" />
        <span>暂无图片</span>
      </div>
    )
  }
  return (
    <img className={`goods-thumb ${className}`} src={url} alt={alt} loading="lazy" onError={() => setFailedUrl(url)} />
  )
}

interface ColorSwatchProps {
  name: string
  hex: string
  imageUrl?: string | null
}

export function ColorSwatch({ name, hex, imageUrl }: ColorSwatchProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  if (imageUrl && imageUrl !== failedUrl) {
    return <img className="color-swatch image" src={imageUrl} alt={`${name}图片色样`} title={`${name} · 图片色样`} loading="lazy" onError={() => setFailedUrl(imageUrl)} />
  }
  return <span className="color-swatch" role="img" aria-label={`${name} ${hex}`} style={{ backgroundColor: hex }} title={`${name} ${hex}`} />
}
