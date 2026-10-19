import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  PRODUCT_IMAGE_EXTENSIONS,
  PRODUCT_IMAGE_MAX_BYTES,
  type Product,
  type ProductImageChange,
  type ProductInput
} from '../../../shared/products'
import { ProductThumb } from './ProductVisuals'
import { Icon } from './Icon'

interface ProductFormProps {
  product: Product | null
  onClose: () => void
  onSaved: () => void
}

interface SkuDraft {
  key: number
  code: string
  colorName: string
  colorHex: string
}

const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/
const DEFAULT_COLOR = '#1F2A44'
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'

let nextDraftKey = 0

function createDraft(sku?: Omit<SkuDraft, 'key'>): SkuDraft {
  nextDraftKey += 1
  return { key: nextDraftKey, code: '', colorName: '', colorHex: DEFAULT_COLOR, ...sku }
}

function fileExtension(file: File): string {
  const dotIndex = file.name.lastIndexOf('.')
  return dotIndex >= 0 ? file.name.slice(dotIndex + 1).toLowerCase() : ''
}

export function ProductForm({ product, onClose, onSaved }: ProductFormProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(product?.name ?? '')
  const [articleNumber, setArticleNumber] = useState(product?.articleNumber ?? '')
  const [skus, setSkus] = useState<SkuDraft[]>(() =>
    product ? product.skus.map(({ code, colorName, colorHex }) => createDraft({ code, colorName, colorHex })) : [createDraft()]
  )
  const [newImage, setNewImage] = useState<File | null>(null)
  const [imageRemoved, setImageRemoved] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  useEffect(() => {
    if (!newImage) {
      setPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(newImage)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [newImage])

  const displayedImage = newImage ? previewUrl : imageRemoved ? null : (product?.imageUrl ?? null)

  function updateSku(key: number, patch: Partial<Omit<SkuDraft, 'key'>>) {
    setSkus((current) => current.map((sku) => (sku.key === key ? { ...sku, ...patch } : sku)))
  }

  function handleImageChange(file: File | undefined) {
    if (!file) {
      return
    }
    if (!(PRODUCT_IMAGE_EXTENSIONS as readonly string[]).includes(fileExtension(file))) {
      setError(`主图仅支持 ${PRODUCT_IMAGE_EXTENSIONS.join('、')} 格式`)
      return
    }
    if (file.size > PRODUCT_IMAGE_MAX_BYTES) {
      setError(`主图不能超过 ${PRODUCT_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
      return
    }
    setError(null)
    setNewImage(file)
    setImageRemoved(false)
  }

  function handleRemoveImage() {
    setNewImage(null)
    setImageRemoved(true)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError(null)

    try {
      const image: ProductImageChange = newImage
        ? { kind: 'replace', extension: fileExtension(newImage), data: new Uint8Array(await newImage.arrayBuffer()) }
        : imageRemoved
          ? { kind: 'remove' }
          : { kind: 'keep' }
      const input: ProductInput = {
        name,
        articleNumber,
        image,
        skus: skus.map(({ code, colorName, colorHex }) => ({ code, colorName, colorHex }))
      }
      const result = product
        ? await window.productApi.update(product.id, input)
        : await window.productApi.create(input)

      if (result.ok) {
        onSaved()
      } else {
        setError(result.message)
      }
    } catch (cause) {
      console.error('Failed to save product:', cause)
      setError('保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="product-dialog"
      aria-labelledby="product-dialog-title"
      aria-describedby="product-dialog-description"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) {
          onClose()
        }
      }}
    >
      <form onSubmit={handleSubmit}>
        <header className="dialog-header">
          <span className="stat-icon green"><Icon name="box" /></span>
          <div>
            <h2 id="product-dialog-title">{product ? '编辑商品' : '新增商品'}</h2>
            <p id="product-dialog-description">完善商品信息，为每个颜色建立专属规格。</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>
            <Icon name="close" />
          </button>
        </header>

        <div className="dialog-body">
          <section className="form-image">
            <h3 className="form-section-title">商品主图</h3>
            <button
              type="button"
              className="form-image-picker"
              aria-label={displayedImage ? '更换商品主图' : '上传商品主图'}
              title={displayedImage ? '点击更换主图' : '点击上传主图'}
              onClick={() => fileInputRef.current?.click()}
            >
              <ProductThumb url={displayedImage} alt="主图预览" className="preview" />
              <span className={`picker-hint${displayedImage ? '' : ' always'}`}>
                {displayedImage ? '更换图片' : '点击上传图片'}
              </span>
            </button>
            <p className="form-image-note">
              支持 PNG、JPG、WebP、GIF<br />
              图片大小不超过 {PRODUCT_IMAGE_MAX_BYTES / 1024 / 1024} MB
            </p>
            {displayedImage && (
              <div className="form-image-actions">
                <button type="button" className="link-button danger" onClick={handleRemoveImage}>
                  移除
                </button>
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept={IMAGE_ACCEPT}
              hidden
              onChange={(event) => handleImageChange(event.target.files?.[0])}
            />
          </section>

          <section className="form-fields">
            <h3 className="form-section-title">基本信息</h3>
            <label className="field">
              <span>商品名称</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：轻量日常帆布包"
                maxLength={200}
                required
              />
            </label>
            <label className="field">
              <span>货号</span>
              <input
                className="mono"
                placeholder="例如：BG-2026-001"
                value={articleNumber}
                onChange={(event) => setArticleNumber(event.target.value)}
                maxLength={100}
                required
              />
            </label>

            <div className="sku-editor">
              <div className="sku-editor-header">
                <span>SKU 规格 <span className="muted">({skus.length})</span></span>
                <button type="button" className="link-button" onClick={() => setSkus((current) => [...current, createDraft()])}>
                  <Icon name="plus" /> 添加 SKU
                </button>
              </div>
              <div className="sku-editor-labels">
                <span>编码</span>
                <span>颜色名称</span>
                <span>色值</span>
                <span />
              </div>
              {skus.map((sku) => (
                <div key={sku.key} className="sku-editor-row">
                  <input
                    className="mono"
                    aria-label="SKU 编码"
                    placeholder="SKU 编码"
                    value={sku.code}
                    onChange={(event) => updateSku(sku.key, { code: event.target.value })}
                    maxLength={100}
                    required
                  />
                  <input
                    aria-label="颜色名称"
                    placeholder="颜色名称"
                    value={sku.colorName}
                    onChange={(event) => updateSku(sku.key, { colorName: event.target.value })}
                    maxLength={50}
                    required
                  />
                  <div className="color-input">
                    <input
                      type="color"
                      aria-label="选择颜色"
                      value={COLOR_HEX_PATTERN.test(sku.colorHex) ? sku.colorHex : '#000000'}
                      onChange={(event) => updateSku(sku.key, { colorHex: event.target.value.toUpperCase() })}
                    />
                    <input
                      className="mono"
                      aria-label="色值"
                      value={sku.colorHex}
                      onChange={(event) => updateSku(sku.key, { colorHex: event.target.value })}
                      pattern="#[0-9a-fA-F]{6}"
                      title="格式为 #RRGGBB"
                      required
                    />
                  </div>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="删除 SKU"
                    disabled={skus.length === 1}
                    onClick={() => setSkus((current) => current.filter((item) => item.key !== sku.key))}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              ))}
            </div>
          </section>
        </div>

        <footer className="dialog-footer">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? '保存中…' : <><Icon name="check" /> 保存商品</>}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
