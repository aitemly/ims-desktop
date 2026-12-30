import { useEffect, useRef } from 'react'
import { Icon } from './Icon'

interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void
  onClose: () => void
}

export function ConfirmDialog({ title, message, confirmLabel = '确认', cancelLabel = '取消', danger = false, onConfirm, onClose }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  function close() {
    if (dialogRef.current?.open) dialogRef.current.close()
    onClose()
  }

  function handleConfirm() {
    onConfirm()
    if (dialogRef.current?.open) dialogRef.current.close()
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-message"
      onCancel={(event) => {
        event.preventDefault()
        event.stopPropagation()
        close()
      }}
    >
      <div className="dialog-header">
        <span className={`stat-icon ${danger ? 'danger' : 'green'}`}><Icon name="alert" /></span>
        <div>
          <h2 id="confirm-dialog-title">{title}</h2>
        </div>
      </div>
      <div className="confirm-body">
        <p id="confirm-dialog-message">{message}</p>
      </div>
      <footer className="dialog-footer">
        <button type="button" className="button" autoFocus onClick={close}>
          {cancelLabel}
        </button>
        <button type="button" className={`button primary${danger ? ' danger' : ''}`} onClick={handleConfirm}>
          {confirmLabel}
        </button>
      </footer>
    </dialog>
  )
}
