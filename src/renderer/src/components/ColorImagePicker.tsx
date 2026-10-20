import { useEffect, useRef, useState } from 'react'
import { GOODS_IMAGE_MAX_BYTES } from '../../../shared/goods'
import { GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'

interface ColorImagePickerProps {
  name: string
  imageUrl: string | null
  file: File | null
  disabled: boolean
  extracting?: boolean
  onChange: (file: File) => void
  onRemove: () => void
}

export function ColorImagePicker({ name, imageUrl, file, disabled, extracting = false, onChange, onRemove }: ColorImagePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!file) {
      setPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(file)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const displayedImage = file ? previewUrl : imageUrl
  const hasImage = Boolean(file || imageUrl)

  return (
    <div className="color-image-picker">
      <button
        type="button"
        className="color-image-preview"
        aria-label={`${hasImage ? '更换' : '上传'}${name}的颜色缩略图`}
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
      >
        <GoodsThumb url={displayedImage} alt={`${name}缩略图`} className="color-preview" />
      </button>
      <div className="color-image-description">
        <strong>颜色缩略图{hasImage ? ' · 已作为颜色值' : ''}</strong>
        <p className="form-help">上传花色、纹理图片作为颜色值。支持 PNG、JPG、WebP、GIF，最大 {GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB；光标在本颜色区域时可直接粘贴（⌘V）剪贴板图片。</p>
        <p className="form-help">自动色值随缩略图更新，从图片宽、高各中间 50% 区域提取主色；点击选色或输入色值后转为手动，固定当前色值。</p>
        <p className="form-help">颜色名称按色值自动匹配，手动修改名称后将保留你的命名。</p>
        {extracting && <p className="form-help" role="status">正在提取图片中心主色…</p>}
        <div className="color-image-actions">
          <button type="button" className="link-button" onClick={() => inputRef.current?.click()} disabled={disabled}>
            <Icon name="image" />{hasImage ? '更换缩略图' : '上传缩略图'}
          </button>
          {hasImage && <button type="button" className="link-button danger" onClick={onRemove} disabled={disabled}>移除图片</button>}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        aria-label={`${name}缩略图文件`}
        hidden
        disabled={disabled}
        onChange={(event) => {
          const selected = event.target.files?.[0]
          if (selected) onChange(selected)
          event.target.value = ''
        }}
      />
    </div>
  )
}
