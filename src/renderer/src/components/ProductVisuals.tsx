import { useState } from 'react'
import { Icon } from './Icon'

interface ProductThumbProps {
  url: string | null
  alt: string
  className?: string
}

export function ProductThumb({ url, alt, className = '' }: ProductThumbProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (!url || failedUrl === url) {
    return (
      <div className={`product-thumb placeholder ${className}`} role="img" aria-label={`${alt}，暂无图片`}>
        <Icon name="image" />
        <span>暂无图片</span>
      </div>
    )
  }
  return (
    <img className={`product-thumb ${className}`} src={url} alt={alt} loading="lazy" onError={() => setFailedUrl(url)} />
  )
}

interface ColorSwatchProps {
  name: string
  hex: string
}

export function ColorSwatch({ name, hex }: ColorSwatchProps) {
  return <span className="color-swatch" style={{ backgroundColor: hex }} title={`${name} ${hex}`} />
}
