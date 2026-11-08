import { useEffect, useRef, useState } from 'react'
import { GOODS_IMAGE_MAX_BYTES } from '../../../shared/goods'
import { GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { FieldHelp } from './FieldHelp'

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
        aria-label={`${hasImage ? '更换' : '上传'} ${name} 的缩略图`}
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
      >
        <GoodsThumb url={displayedImage} alt={`${name}缩略图`} className="color-preview" />
      </button>
      <div className="color-image-description">
        <strong className="field-heading">颜色缩略图<FieldHelp label="颜色缩略图">{`上传花色、纹理图片作为颜色值。支持 PNG、JPG、WebP、GIF，最大 ${GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB；光标在本颜色区域时可直接粘贴（⌘V / Ctrl+V）剪贴板图片。有图时优先显示图片色样，色值作为备用。`}</FieldHelp></strong>
        <p className="form-help" role="status" aria-live="polite">{extracting ? '正在提取图片中心主色…' : ''}</p>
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
