import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'

export function FieldHelp({ label, children }: { label: string; children: string }) {
  const id = useId()
  const triggerRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLSpanElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ left: 0, top: 0 })

  function cancelTimer() {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }

  function close() {
    cancelTimer()
    setOpen(false)
  }

  function scheduleOpen() {
    cancelTimer()
    timerRef.current = setTimeout(() => setOpen(true), 500)
  }

  function scheduleClose() {
    cancelTimer()
    timerRef.current = setTimeout(() => setOpen(false), 120)
  }

  useEffect(() => () => cancelTimer(), [])

  useLayoutEffect(() => {
    if (!open) return
    const positionTooltip = () => {
      const trigger = triggerRef.current!.getBoundingClientRect()
      const body = triggerRef.current!.closest('.dialog-body')?.getBoundingClientRect()
      if (trigger.bottom < (body?.top ?? 0) || trigger.top > (body?.bottom ?? window.innerHeight)) {
        close()
        return
      }
      const tooltip = tooltipRef.current!.getBoundingClientRect()
      setPosition({
        left: Math.max(8, Math.min(trigger.left, window.innerWidth - tooltip.width - 8)),
        top: trigger.bottom + 8 + tooltip.height <= window.innerHeight - 8
          ? trigger.bottom + 8 : Math.max(8, trigger.top - tooltip.height - 8)
      })
    }
    positionTooltip()
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', escape, true)
    window.addEventListener('resize', close)
    document.addEventListener('scroll', positionTooltip, true)
    return () => {
      document.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', positionTooltip, true)
    }
  }, [open])

  return (
    <>
      <span
        ref={triggerRef}
        className="field-help"
        role="button"
        tabIndex={0}
        aria-label={`${label}说明`}
        aria-describedby={open ? id : undefined}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        onFocus={() => { cancelTimer(); setOpen(true) }}
        onBlur={close}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => { event.preventDefault(); event.stopPropagation(); cancelTimer(); setOpen(true) }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            cancelTimer()
            setOpen(true)
          }
        }}
      >
        <Icon name="help" />
      </span>
      {open && createPortal(
        <span ref={tooltipRef} id={id} role="tooltip" className="field-help-tooltip" style={position} onMouseEnter={cancelTimer} onMouseLeave={scheduleClose}>
          {children}
        </span>,
        // Keep the tooltip inside the modal's top layer, outside its scrolling body.
        triggerRef.current?.closest('dialog') ?? document.body
      )}
    </>
  )
}
