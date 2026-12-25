import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '../ConfirmDialog'
import { Icon } from '../Icon'
import { useAuthState } from '../AuthGate'
import { SETTINGS_SECTIONS } from './registry'
import { useSettings } from './SettingsProvider'
import { UnsavedChangesContext, type UnsavedChangesGuard } from './unsaved-changes'
import { useSwitchGuard } from '../switch-guard'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
}

export function SettingsDrawer({ open, onClose }: SettingsDrawerProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const { settings, loading, loadError, refresh } = useSettings()
  const { auth } = useAuthState()
  const [activeSection, setActiveSection] = useState('account')
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const guardsRef = useRef(new Set<UnsavedChangesGuard>())
  const openRef = useRef(open)
  openRef.current = open
  useSwitchGuard(() => (openRef.current && [...guardsRef.current].some((guard) => guard.hasUnsavedChanges()) ? '全局设置中有未保存的输入' : null))
  const registerGuard = useCallback<RegisterGuard>((guard) => {
    guardsRef.current.add(guard)
    return () => { guardsRef.current.delete(guard) }
  }, [])
  const sections = useMemo(() => settings === null ? [] : SETTINGS_SECTIONS
    .filter((section) => section.visible?.({ settings, auth }) ?? true)
    .sort((a, b) => a.order - b.order), [settings, auth])

  // 确认框已打开时不能再触发抽屉级关闭，避免两层 dialog 叠在一起
  const requestClose = useCallback(() => {
    if (confirmingDiscard) return
    const dirty = [...guardsRef.current].some((guard) => guard.hasUnsavedChanges())
    if (dirty) setConfirmingDiscard(true)
    else onClose()
  }, [onClose, confirmingDiscard])

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  }, [open])

  // 打开期间弹出的确认框关闭后，重新显示抽屉，避免确认期间抽屉被关掉
  useEffect(() => {
    const dialog = ref.current
    if (!dialog || !open || dialog.open || !confirmingDiscard) return
    dialog.showModal()
  }, [open, confirmingDiscard])

  useEffect(() => {
    if (sections.length > 0 && !sections.some((section) => section.id === activeSection)) {
      setActiveSection(sections[0].id)
    }
  }, [sections, activeSection])

  return (
    <dialog
      ref={ref}
      id="settings-drawer"
      className="settings-drawer"
      aria-labelledby="settings-title"
      onCancel={(event) => { event.preventDefault(); requestClose() }}
      onClose={() => { if (open) onClose() }}
    >
      <header className="settings-drawer-header">
        <div>
          <h2 id="settings-title">全局设置</h2>
          <p>管理此设备上的应用偏好</p>
        </div>
        <button type="button" className="icon-button" aria-label="关闭设置" onClick={requestClose}>
          <Icon name="close" />
        </button>
      </header>
      <div className={`settings-drawer-layout ${sections.length > 1 ? 'with-navigation' : ''}`}>
        {sections.length > 1 && (
          <nav className="settings-drawer-nav" aria-label="设置区块">
            {sections.map((section) => (
              <button
                type="button"
                key={section.id}
                aria-current={activeSection === section.id ? 'true' : undefined}
                onClick={() => {
                  setActiveSection(section.id)
                  document.getElementById(`settings-section-${section.id}`)?.scrollIntoView({ block: 'start' })
                }}
              >
                {section.icon && <Icon name={section.icon} />}{section.title}
              </button>
            ))}
          </nav>
        )}
        <div className="settings-drawer-body" aria-busy={loading}>
          {loading && settings === null ? (
            <div className="settings-status" role="status"><span className="loading-spinner" aria-hidden="true" />正在加载设置…</div>
          ) : loadError && settings === null ? (
            <div className="settings-status" role="alert">
              <p>{loadError}</p>
              <button type="button" className="button" onClick={() => void refresh()}>重新加载</button>
            </div>
          ) : sections.length === 0 ? (
            <div className="settings-status">暂无可用的设置项</div>
          ) : open && sections.map(({ id, title, description, Component }) => (
            <section className="settings-section" id={`settings-section-${id}`} aria-labelledby={`settings-section-title-${id}`} key={id}>
              <header>
                <h3 id={`settings-section-title-${id}`}>{title}</h3>
                {description && <p>{description}</p>}
              </header>
              <UnsavedChangesContext.Provider value={registerGuard}>
                <Component />
              </UnsavedChangesContext.Provider>
            </section>
          ))}
        </div>
      </div>
      {confirmingDiscard && (
        <ConfirmDialog
          title="放弃修改"
          message="有尚未保存的设置内容，确定关闭并放弃吗？"
          confirmLabel="放弃修改"
          danger
          onConfirm={() => {
            setConfirmingDiscard(false)
            onClose()
          }}
          onClose={() => setConfirmingDiscard(false)}
        />
      )}
    </dialog>
  )
}

type RegisterGuard = (guard: UnsavedChangesGuard) => () => void
