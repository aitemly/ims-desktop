import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  GOODS_IMAGE_EXTENSIONS,
  GOODS_IMAGE_MAX_BYTES,
  DEFAULT_COLOR_HEX,
  CARTON_SIZE_MAX_LENGTH,
  cartonsForStock,
  type Goods,
  type GoodsImageChange,
  type GoodsInput
} from '../../../shared/goods'
import { GoodsThumb } from './GoodsVisuals'
import { Icon } from './Icon'
import { ColorImagePicker } from './ColorImagePicker'
import { attributeDraft, createColorDraft, withCartonSize, withColorHex, type AttributeDraft, type ColorDraft } from './goods-drafts'
import { extractCenterColor } from './dominant-color'

interface GoodsFormProps {
  goods: Goods | null
  onClose: () => void
  onSaved: () => void
}

const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/
const COLOR_SOURCE_LABELS = { auto: '自动生成', picker: '手动选色', input: '手动输入' }
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'
const CLIPBOARD_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}
interface AttributeField {
  key: 'cartonSize' | 'volume' | 'capacity' | 'weight'
  label: string
  step?: string
  max?: number
  readOnly?: boolean
}
const ATTRIBUTE_FIELDS: readonly AttributeField[] = [
  { key: 'cartonSize', label: '箱规（长*宽*高，cm）' },
  { key: 'volume', label: '体积（m³，自动计算）', readOnly: true },
  { key: 'capacity', label: '容量（个/箱）', step: '1', max: Number.MAX_SAFE_INTEGER },
  { key: 'weight', label: '重量（g）', step: '0.0001', max: Number.MAX_SAFE_INTEGER }
]

function fileExtension(file: File): string {
  const dotIndex = file.name.lastIndexOf('.')
  return dotIndex >= 0 ? file.name.slice(dotIndex + 1).toLowerCase() : ''
}

function pastedImageFile(data: DataTransfer | null): File | null {
  for (const item of data?.items ?? []) {
    if (item.kind !== 'file') continue
    const extension = CLIPBOARD_MIME_EXTENSIONS[item.type]
    const file = extension ? item.getAsFile() : null
    if (file) {
      return new File([file], `pasted-image.${extension}`, { type: file.type })
    }
  }
  return null
}

// 颜色编码按「货号-001」自动递增生成，跳过已占用的编码
function nextColorCode(articleNumber: string, colors: Array<Pick<ColorDraft, 'code'>>): string {
  const used = new Set(colors.map((color) => color.code))
  let serial = 1
  let code = `${articleNumber}-001`
  while (used.has(code)) {
    serial += 1
    code = `${articleNumber}-${String(serial).padStart(3, '0')}`
  }
  return code
}

export function GoodsForm({ goods, onClose, onSaved }: GoodsFormProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(goods?.name ?? '')
  const [articleNumber, setArticleNumber] = useState(goods?.articleNumber ?? '')
  const [attributes, setAttributes] = useState<AttributeDraft>(() => attributeDraft(goods ?? undefined))
  const [colors, setColors] = useState<ColorDraft[]>(() =>
    goods ? goods.colors.map((color) => createColorDraft(attributeDraft(goods), color)) : []
  )
  const [newImage, setNewImage] = useState<File | null>(null)
  const [imageRemoved, setImageRemoved] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [focusColorKey, setFocusColorKey] = useState<number | null>(null)
  const colorImageJobs = useRef(new Map<number, symbol>())
  const [extractingKeys, setExtractingKeys] = useState<ReadonlySet<number>>(new Set())

  useEffect(() => {
    dialogRef.current?.showModal()
    return () => colorImageJobs.current.clear()
  }, [])

  // 新增颜色后滚动到该颜色区块并聚焦编码输入框
  useEffect(() => {
    if (focusColorKey === null) return
    const item = dialogRef.current?.querySelector(`[data-color-key="${focusColorKey}"]`)
    const input = item?.querySelector('input[aria-label="颜色编码"]')
    if (item && input instanceof HTMLElement) {
      item.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      input.focus()
      setFocusColorKey(null)
    }
  }, [focusColorKey, colors])

  const colorsRef = useRef(colors)
  colorsRef.current = colors

  // 表单撤销：焦点在输入框时交给浏览器原生撤销，否则回退到上一个表单快照
  interface FormSnapshot {
    name: string
    articleNumber: string
    attributes: AttributeDraft
    colors: ColorDraft[]
    newImage: File | null
    imageRemoved: boolean
  }
  const snapshotRef = useRef<FormSnapshot>({ name, articleNumber, attributes, colors, newImage, imageRemoved })
  const undoPastRef = useRef<FormSnapshot[]>([])
  const restoringRef = useRef(false)

  useEffect(() => {
    const current: FormSnapshot = { name, articleNumber, attributes, colors, newImage, imageRemoved }
    if (restoringRef.current) {
      restoringRef.current = false
    } else {
      undoPastRef.current.push(snapshotRef.current)
      if (undoPastRef.current.length > 100) {
        undoPastRef.current.shift()
      }
    }
    snapshotRef.current = current
  }, [name, articleNumber, attributes, colors, newImage, imageRemoved])

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z' || event.shiftKey) return
      if (saving) return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      const previous = undoPastRef.current.pop()
      if (!previous) return
      event.preventDefault()
      restoringRef.current = true
      colorImageJobs.current.clear()
      setExtractingKeys(new Set())
      setName(previous.name)
      setArticleNumber(previous.articleNumber)
      setAttributes(previous.attributes)
      setColors(previous.colors)
      setNewImage(previous.newImage)
      setImageRemoved(previous.imageRemoved)
      setError(null)
    }
    document.addEventListener('keydown', handleKeydown)
    return () => document.removeEventListener('keydown', handleKeydown)
  }, [saving])

  useEffect(() => {
    function handlePaste(event: ClipboardEvent) {
      if (saving) return
      const file = pastedImageFile(event.clipboardData)
      if (!file) return
      // 输入框中剪贴板带有文本时不拦截，保留正常的文本粘贴
      const target = event.target
      if (
        (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
        event.clipboardData?.types.includes('text/plain')
      ) {
        return
      }
      event.preventDefault()
      const colorItem = target instanceof HTMLElement ? target.closest('[data-color-key]') : null
      const colorKey = colorItem instanceof HTMLElement ? Number(colorItem.dataset.colorKey) : NaN
      if (colorsRef.current.some((color) => color.key === colorKey)) {
        handleColorImageChange(colorKey, file)
      } else {
        handleImageChange(file)
      }
    }
    document.addEventListener('paste', handlePaste)
    return () => document.removeEventListener('paste', handlePaste)
  }, [saving])

  useEffect(() => {
    if (!newImage) {
      setPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(newImage)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [newImage])

  const displayedImage = newImage ? previewUrl : imageRemoved ? null : (goods?.imageUrl ?? null)
  const stock = colors.reduce((total, color) => total + Number(color.stock), 0)

  function cancelColorImageJob(key: number) {
    colorImageJobs.current.delete(key)
    setExtractingKeys((current) => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      return next
    })
  }

  function updateColor(key: number, patch: Partial<Omit<ColorDraft, 'key'>>) {
    if (patch.colorHex !== undefined || patch.colorHexSource !== undefined || patch.imageRemoved) cancelColorImageJob(key)
    setColors((current) => current.map((color) => {
      if (color.key !== key) return color
      const next = { ...color, ...patch }
      return patch.colorHex === undefined ? next : withColorHex(next, patch.colorHex)
    }))
  }

  function restoreAutomaticColor(key: number) {
    if (!window.confirm('恢复自动匹配？颜色名称将按当前色值重新生成，之后上传、更换或粘贴缩略图时，色值和名称将自动更新。')) return
    setColors((current) => current.map((color) => color.key === key
      ? withColorHex({ ...color, colorHexSource: 'auto', colorNameSource: 'auto' }, COLOR_HEX_PATTERN.test(color.colorHex) ? color.colorHex : DEFAULT_COLOR_HEX)
      : color))
  }

  function handleImageChange(file: File | undefined) {
    if (!file) {
      return
    }
    if (!(GOODS_IMAGE_EXTENSIONS as readonly string[]).includes(fileExtension(file))) {
      setError(`主图仅支持 ${GOODS_IMAGE_EXTENSIONS.join('、')} 格式`)
      return
    }
    if (file.size > GOODS_IMAGE_MAX_BYTES) {
      setError(`主图不能超过 ${GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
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

  function handleColorImageChange(key: number, file: File) {
    if (!(GOODS_IMAGE_EXTENSIONS as readonly string[]).includes(fileExtension(file))) {
      setError(`颜色缩略图仅支持 ${GOODS_IMAGE_EXTENSIONS.join('、')} 格式`)
      return
    }
    if (file.size === 0 || file.size > GOODS_IMAGE_MAX_BYTES) {
      setError(`颜色缩略图不能为空，且不能超过 ${GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
      return
    }
    setError(null)
    updateColor(key, { newImage: file, imageRemoved: false })
    cancelColorImageJob(key)
    const color = colorsRef.current.find((color) => color.key === key)
    if (color?.colorHexSource !== 'auto') return
    const job = Symbol()
    colorImageJobs.current.set(key, job)
    setExtractingKeys((current) => new Set(current).add(key))
    void extractCenterColor(file).then((hex) => {
      if (!hex || colorImageJobs.current.get(key) !== job) return
      setColors((current) => current.map((color) => color.key === key && color.newImage === file && !color.imageRemoved && color.colorHexSource === 'auto'
        ? withColorHex(color, hex) : color))
    }).catch(() => {
      // Keep the image and default color if decoding fails; manual color entry remains available.
    }).finally(() => {
      if (colorImageJobs.current.get(key) !== job) return
      colorImageJobs.current.delete(key)
      setExtractingKeys((current) => { const next = new Set(current); next.delete(key); return next })
    })
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (colorImageJobs.current.size > 0) return
    if (colors.length === 0) {
      setError('请至少添加一种颜色')
      return
    }
    if (!Number.isSafeInteger(stock)) {
      setError('货品总库存超出允许范围')
      return
    }
    setSaving(true)
    setError(null)

    try {
      const image: GoodsImageChange = newImage
        ? { kind: 'replace', extension: fileExtension(newImage), data: new Uint8Array(await newImage.arrayBuffer()) }
        : imageRemoved
          ? { kind: 'remove' }
          : { kind: 'keep' }
      const input: GoodsInput = {
        name,
        articleNumber,
        unitPrice: Number(attributes.unitPrice),
        cartonSize: attributes.cartonSize,
        volume: Number(attributes.volume),
        capacity: Number(attributes.capacity),
        weight: Number(attributes.weight),
        image,
        colors: await Promise.all(colors.map(async ({ id, code, colorName, colorNameSource, colorHex, colorHexSource, stock, unitPrice, weight, newImage, imageRemoved }) => ({
          id,
          code,
          colorName,
          colorNameSource,
          colorHex,
          colorHexSource,
          image: newImage
            ? { kind: 'replace' as const, extension: fileExtension(newImage), data: new Uint8Array(await newImage.arrayBuffer()) }
            : imageRemoved ? { kind: 'remove' as const } : { kind: 'keep' as const },
          stock: Number(stock),
          unitPrice: Number(unitPrice),
          weight: Number(weight)
        })))
      }
      const result = goods
        ? await window.goodsApi.update(goods.id, input)
        : await window.goodsApi.create(input)

      if (result.ok) {
        onSaved()
      } else {
        setError(result.message)
      }
    } catch (cause) {
      console.error('Failed to save goods:', cause)
      setError('保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="goods-dialog"
      aria-labelledby="goods-dialog-title"
      aria-describedby="goods-dialog-description"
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
            <h2 id="goods-dialog-title">{goods ? '编辑货品' : '新增货品'}</h2>
            <p id="goods-dialog-description">完善货品信息，为每种颜色建立专属规格。</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>
            <Icon name="close" />
          </button>
        </header>

        <div className="dialog-body">
          <section className="form-image">
            <h3 className="form-section-title">货品主图</h3>
            <button
              type="button"
              className="form-image-picker"
              aria-label={displayedImage ? '更换货品主图' : '上传货品主图'}
              title={displayedImage ? '点击更换主图' : '点击上传主图'}
              onClick={() => fileInputRef.current?.click()}
            >
              <GoodsThumb url={displayedImage} alt="主图预览" className="preview" />
              <span className={`picker-hint${displayedImage ? '' : ' always'}`}>
                {displayedImage ? '更换图片' : '点击上传图片'}
              </span>
            </button>
            <p className="form-image-note">
              支持 PNG、JPG、WebP、GIF，不超过 {GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB<br />
              也可以直接粘贴（⌘V）剪贴板中的图片
            </p>
            {displayedImage && (
              <div className="form-image-actions">
                <button type="button" className="link-button danger" onClick={handleRemoveImage}>
                  移除图片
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
            <div className="basic-fields">
              <label className="field">
                <span>{goods ? '货号（创建后不可修改）' : '货号（唯一）'}</span>
                <input
                  className="mono"
                  placeholder="例如：BG-2026-001"
                  value={articleNumber}
                  onChange={(event) => setArticleNumber(event.target.value)}
                  maxLength={100}
                  readOnly={Boolean(goods)}
                  required
                />
              </label>
              <label className="field">
                <span>货品名称（选填）</span>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="例如：轻量日常帆布包"
                  maxLength={200}
                />
              </label>
            </div>

            <div className="attribute-fields">
              <label className="field">
                <span>货品库存（自动汇总）</span>
                <input type="number" value={stock} readOnly aria-label="货品库存" />
              </label>
              <label className="field">
                <span>单价（元）</span>
                <input
                  type="number" min="0" max={Number.MAX_SAFE_INTEGER / 100} step="0.01"
                  value={attributes.unitPrice}
                  onChange={(event) => setAttributes((current) => ({ ...current, unitPrice: event.target.value }))}
                  required
                />
              </label>
            </div>
            <section className="packaging-section" aria-label="货品包装属性">
              <h3 className="form-section-title">包装属性</h3>
              <p className="form-help">箱规为批量装货的包装箱尺寸；容量为每箱个数，0 表示未设置。</p>
              <div className="attribute-fields">
                {ATTRIBUTE_FIELDS.map(({ key, label, step, max, readOnly }) => (
                  <label key={key} className="field">
                    <span>{label}</span>
                    <input
                      type={key === 'cartonSize' ? 'text' : 'number'}
                      min={key === 'cartonSize' ? undefined : 0}
                      max={max}
                      step={step}
                      maxLength={key === 'cartonSize' ? CARTON_SIZE_MAX_LENGTH : undefined}
                      placeholder={key === 'cartonSize' ? '例如：75*44*74' : undefined}
                      aria-label={key === 'cartonSize' ? '货品箱规' : key === 'volume' ? '货品体积（自动计算）' : key === 'capacity' ? '货品容量' : undefined}
                      value={attributes[key]}
                      readOnly={readOnly}
                      onChange={readOnly ? undefined : (event) => setAttributes((current) => key === 'cartonSize'
                        ? withCartonSize(current, event.target.value)
                        : { ...current, [key]: event.target.value })}
                      required={key !== 'cartonSize'}
                    />
                  </label>
                ))}
                <label className="field">
                  <span>所需箱数（自动计算）</span>
                  <input
                    aria-label="所需箱数" title="各颜色总库存合计 ÷ 容量，向上取整"
                    value={cartonsForStock(stock, Number(attributes.capacity)) ?? '—'} readOnly
                  />
                </label>
              </div>
            </section>

            <div className="color-editor">
              <div className="color-editor-header">
                <span>颜色 <span className="muted">({colors.length})</span></span>
                <button
                  type="button"
                  className="link-button"
                  disabled={!articleNumber.trim()}
                  title={articleNumber.trim() ? undefined : '请先填写货号'}
                  onClick={() => {
                    const draft = createColorDraft(attributes, undefined, nextColorCode(articleNumber.trim(), colors))
                    setColors((current) => [...current, draft])
                    setFocusColorKey(draft.key)
                  }}
                >
                  <Icon name="plus" /> 添加颜色
                </button>
              </div>
              <p className="form-help">添加颜色前需先填写货号，颜色编码按「货号-序号」自动生成，新增颜色可修改；新增颜色自动填入当前货品单价和重量，库存默认为 0。</p>
              {colors.length === 0 && <p className="color-editor-empty">先填写货品默认属性，再添加第一种颜色。</p>}
              {colors.map((color, index) => (
                <div key={color.key} className="color-editor-item" data-color-key={color.key}>
                  <div className="color-item-heading">
                    <span>颜色{index + 1}</span>
                    <div className="color-item-actions">
                      {(color.colorHexSource !== 'auto' || color.colorNameSource !== 'auto') && (
                        <button
                          type="button"
                          className="icon-button color-auto-reset"
                          aria-label={`恢复颜色${index + 1}的自动匹配`}
                          title="恢复自动匹配"
                          disabled={saving}
                          onClick={() => restoreAutomaticColor(color.key)}
                        >
                          <Icon name="reset" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`删除颜色${index + 1}`}
                        disabled={colors.length === 1}
                        onClick={() => {
                          cancelColorImageJob(color.key)
                          setColors((current) => current.filter((item) => item.key !== color.key))
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                  <div className="color-editor-row">
                    <label className="field">
                      <span>颜色编码{goods && color.id !== undefined ? '（不可修改）' : ''}</span>
                      <input
                        className="mono"
                        aria-label="颜色编码"
                        placeholder="颜色编码"
                        value={color.code}
                        onChange={(event) => updateColor(color.key, { code: event.target.value })}
                        maxLength={100}
                        readOnly={Boolean(goods) && color.id !== undefined}
                        required
                      />
                    </label>
                    <label className="field">
                      <span>颜色名称（选填）<small className="color-source" aria-label="颜色名称来源">{color.colorNameSource === 'auto' ? ' · 自动命名' : ' · 手动输入'}</small></span>
                      <input
                        aria-label="颜色名称"
                        placeholder="颜色名称"
                        value={color.colorName}
                        onChange={(event) => updateColor(color.key, { colorName: event.target.value, colorNameSource: 'input' })}
                        maxLength={50}
                      />
                    </label>
                    <div className="field">
                      <span className="color-value-heading">
                        {color.newImage || (color.imageUrl && !color.imageRemoved) ? '备用色值' : '色值'}
                        <small className={`color-source ${color.colorHexSource}`} aria-label="色值来源">{COLOR_SOURCE_LABELS[color.colorHexSource]}</small>
                      </span>
                      <div className="color-input">
                        <input
                          type="color"
                          aria-label="选择颜色"
                          value={COLOR_HEX_PATTERN.test(color.colorHex) ? color.colorHex : DEFAULT_COLOR_HEX}
                          onClick={() => updateColor(color.key, { colorHexSource: 'picker' })}
                          onChange={(event) => updateColor(color.key, { colorHex: event.target.value.toUpperCase(), colorHexSource: 'picker' })}
                        />
                        <input
                          className="mono"
                          aria-label="色值"
                          value={color.colorHex}
                          onChange={(event) => updateColor(color.key, { colorHex: event.target.value, colorHexSource: 'input' })}
                          pattern="#[0-9a-fA-F]{6}"
                          title="格式为 #RRGGBB"
                          required
                        />
                      </div>
                    </div>
                  </div>
                  <ColorImagePicker
                    name={color.colorName || `颜色 ${index + 1}`}
                    imageUrl={color.imageRemoved ? null : color.imageUrl}
                    file={color.newImage}
                    disabled={saving}
                    extracting={extractingKeys.has(color.key)}
                    onChange={(file) => handleColorImageChange(color.key, file)}
                    onRemove={() => updateColor(color.key, { newImage: null, imageRemoved: true })}
                  />
                  <div className="attribute-fields">
                    <label className="field">
                      <span>库存</span>
                      <input
                        type="number"
                        min="0"
                        max={Number.MAX_SAFE_INTEGER}
                        step="1"
                        value={color.stock}
                        onChange={(event) => updateColor(color.key, { stock: event.target.value })}
                        required
                      />
                    </label>
                    {(['unitPrice', 'weight'] as const).map((key) => (
                      <label key={key} className="field">
                        <span>{key === 'unitPrice' ? '单价（元）' : '重量（g）'}</span>
                        <input
                          type="number" min="0"
                          max={key === 'unitPrice' ? Number.MAX_SAFE_INTEGER / 100 : Number.MAX_SAFE_INTEGER}
                          step={key === 'unitPrice' ? '0.01' : '0.0001'}
                          value={color[key]}
                          onChange={(event) => updateColor(color.key, { [key]: event.target.value })}
                          required
                        />
                      </label>
                    ))}
                  </div>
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
          <button type="submit" className="button primary" disabled={saving || extractingKeys.size > 0}>
            {saving ? '保存中…' : <><Icon name="check" /> 保存货品</>}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
