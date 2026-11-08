import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CARTON_SIZE_MAX_LENGTH } from '../../../shared/goods'
import { Icon } from './Icon'

interface CartonSizeInputProps {
  value: string
  options: readonly string[]
  onChange: (value: string) => void
}

export function CartonSizeInput({ value, options, onChange }: CartonSizeInputProps) {
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [active, setActive] = useState(-1)
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0, maxHeight: 240 })
  const query = filter.replace(/\s+/g, '').replace(/[xX×]/g, '*')
  const matches = options.filter((option) => option.includes(query))

  function showOptions() {
    setFilter('')
    setActive(options.indexOf(value))
    setOpen(true)
  }

  function select(size: string) {
    onChange(size)
    setOpen(false)
    inputRef.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!open) return
    function positionMenu() {
      const input = inputRef.current!.getBoundingClientRect()
      const body = inputRef.current!.closest('.dialog-body')?.getBoundingClientRect()
      if (input.bottom < (body?.top ?? 0) || input.top > (body?.bottom ?? innerHeight)) {
        setOpen(false)
        return
      }
      const menu = menuRef.current!
      menu.style.width = `${input.width}px`
      const height = Math.min(240, menu.firstElementChild!.getBoundingClientRect().height + menu.lastElementChild!.scrollHeight + 10)
      const below = innerHeight - input.bottom - 14
      const above = input.top - 14
      const upwards = below < height && above > below
      const maxHeight = Math.min(240, Math.max(0, upwards ? above : below))
      setPosition({
        left: Math.max(8, Math.min(input.left, innerWidth - input.width - 8)),
        top: upwards ? input.top - Math.min(height, maxHeight) - 6 : input.bottom + 6,
        width: input.width,
        maxHeight
      })
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) setOpen(false)
    }
    function scroll(event: Event) {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      positionMenu()
    }
    function closeMenu() {
      setOpen(false)
    }
    positionMenu()
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', closeMenu)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', closeMenu)
    }
  }, [open, matches.length])

  useLayoutEffect(() => {
    if (!open || active < 0) return
    const list = menuRef.current?.lastElementChild
    const option = list?.children[active]
    if (!(list instanceof HTMLElement) || !option) return
    const bounds = list.getBoundingClientRect()
    const item = option.getBoundingClientRect()
    if (item.top < bounds.top) list.scrollTop -= bounds.top - item.top
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom
  }, [open, active])

  return (
    <div ref={rootRef} className="carton-size-input" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget) && !menuRef.current?.contains(event.relatedTarget)) setOpen(false)
    }}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="货品箱规"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={id}
        aria-activedescendant={open && active >= 0 && active < matches.length ? `${id}-${active}` : undefined}
        autoComplete="off"
        maxLength={CARTON_SIZE_MAX_LENGTH}
        placeholder="例如：75*44*74"
        value={value}
        onFocus={showOptions}
        onChange={(event) => {
          onChange(event.target.value)
          setFilter(event.target.value)
          setActive(-1)
          setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (!open) {
              showOptions()
              setActive(event.key === 'ArrowDown' ? 0 : options.length - 1)
            } else if (matches.length) {
              setActive((current) => event.key === 'ArrowDown'
                ? (current + 1) % matches.length : Math.max(0, current - 1))
            }
          } else if (event.key === 'Enter' && open && matches[active]) {
            event.preventDefault()
            select(matches[active])
          } else if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          } else if (event.key === 'Tab') {
            // 接受当前高亮项后继续移动焦点
            if (open && active >= 0 && matches[active]) select(matches[active])
            else setOpen(false)
          }
        }}
      />
      <button
        type="button"
        className="carton-size-toggle"
        aria-label="选择已有箱规"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault()
          inputRef.current?.focus({ preventScroll: true })
          if (open) setOpen(false)
          else showOptions()
        }}
      ><Icon name="chevron" /></button>
      {open && createPortal(
        <div ref={menuRef} className="carton-size-menu" style={position}>
          <div className="carton-size-menu-heading"><span>已有箱规</span><span>{matches.length} 项</span></div>
          <div id={id} role="listbox" aria-label="已有箱规" className="carton-size-options">
            {matches.map((size, index) => (
              <div
                key={size}
                id={`${id}-${index}`}
                role="option"
                aria-selected={size === value}
                className={`carton-size-option${index === active ? ' active' : ''}`}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => select(size)}
              ><span className="mono">{size}</span>{size === value && <Icon name="check" />}</div>
            ))}
            {!matches.length && <p className="carton-size-empty">{options.length ? '无匹配箱规，可继续手动输入' : '暂无已有箱规，可手动输入'}</p>}
          </div>
        </div>,
        rootRef.current?.closest('dialog') ?? document.body
      )}
    </div>
  )
}
