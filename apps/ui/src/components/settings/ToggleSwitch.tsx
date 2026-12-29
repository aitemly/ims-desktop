import type { KeyboardEventHandler } from 'react'

interface ToggleSwitchProps {
  checked: boolean
  /** 行内已有可见标题时用 labelledBy 关联，避免与 aria-label 重复朗读 */
  labelledBy?: string
  label?: string
  disabled?: boolean
  busy?: boolean
  id?: string
  onToggle: () => void
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>
}

export function ToggleSwitch({ checked, labelledBy, label, disabled = false, busy = false, id, onToggle, onKeyDown }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      id={id}
      className="toggle-switch"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      aria-busy={busy}
      disabled={disabled || busy}
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      <span className="toggle-switch-track" aria-hidden="true"><span className="toggle-switch-thumb" /></span>
    </button>
  )
}
