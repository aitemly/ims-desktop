import type { KeyboardEventHandler } from 'react'

interface ToggleSwitchProps {
  checked: boolean
  label: string
  disabled?: boolean
  busy?: boolean
  id?: string
  'aria-expanded'?: boolean
  'aria-controls'?: string
  onToggle: () => void
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>
}

export function ToggleSwitch({ checked, label, disabled = false, busy = false, id, 'aria-expanded': ariaExpanded, 'aria-controls': ariaControls, onToggle, onKeyDown }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      id={id}
      className="toggle-switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      disabled={disabled || busy}
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      <span className="toggle-switch-track" aria-hidden="true"><span className="toggle-switch-thumb" /></span>
    </button>
  )
}
