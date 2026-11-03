interface ToggleSwitchProps {
  checked: boolean
  label: string
  disabled?: boolean
  busy?: boolean
  onToggle: () => void
}

export function ToggleSwitch({ checked, label, disabled = false, busy = false, onToggle }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      className="toggle-switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy}
      disabled={disabled || busy}
      onClick={onToggle}
    >
      <span className="toggle-switch-track" aria-hidden="true"><span className="toggle-switch-thumb" /></span>
    </button>
  )
}
