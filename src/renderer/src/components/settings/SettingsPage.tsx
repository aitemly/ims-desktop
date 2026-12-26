import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '../ConfirmDialog'
import { Icon } from '../Icon'
import { useAuthState } from '../AuthGate'
import { useSwitchGuard } from '../switch-guard'
import { SETTINGS_SECTIONS } from './registry'
import { useSettings } from './SettingsProvider'
import { UnsavedChangesContext, type RegisterUnsavedChangesGuard, type UnsavedChangesGuard } from './unsaved-changes'

interface SettingsPageProps {
  onClose: () => void
  initialSection?: string | null
}

/** 独立的全局设置页面：占满整个窗口，左侧区块导航 + 右侧滚动内容，Esc / 返回按钮回到工作区。 */
export function SettingsPage({ onClose, initialSection = null }: SettingsPageProps) {
  const { settings, loading, loadError, refresh } = useSettings()
  const { auth } = useAuthState()
  const [activeSection, setActiveSection] = useState(initialSection ?? 'account')
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const initialScrollDoneRef = useRef(false)
  const guardsRef = useRef(new Set<UnsavedChangesGuard>())
  const bodyRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)

  // 组件仅在设置页打开时挂载，因此脏状态期间始终阻塞数据源切换
  useSwitchGuard(() => ([...guardsRef.current].some((guard) => guard.hasUnsavedChanges()) ? '全局设置中有未保存的输入' : null))
  const registerGuard = useCallback<RegisterUnsavedChangesGuard>((guard) => {
    guardsRef.current.add(guard)
    return () => { guardsRef.current.delete(guard) }
  }, [])
  const sections = useMemo(() => settings === null ? [] : SETTINGS_SECTIONS
    .filter((section) => section.visible?.({ settings, auth }) ?? true)
    .sort((a, b) => a.order - b.order), [settings, auth])
  const withNavigation = sections.length > 1

  const requestClose = useCallback(() => {
    if (confirmingDiscard) return
    const dirty = [...guardsRef.current].some((guard) => guard.hasUnsavedChanges())
    if (dirty) setConfirmingDiscard(true)
    else onClose()
  }, [onClose, confirmingDiscard])

  // 页面打开时聚焦标题；关闭后把焦点还给工作区顶栏的齿轮按钮
  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true })

    return () => {
      setTimeout(() => {
        document.querySelector<HTMLElement>('.settings-trigger')?.focus({ preventScroll: true })
      }, 0)
    }
  }, [])

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // 内联确认框或其它模态框打开时，Esc 只处理最内层
      if (confirmingDiscard || document.querySelector('dialog[open]')) return
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', handleKeydown)
    return () => window.removeEventListener('keydown', handleKeydown)
  }, [requestClose, confirmingDiscard])

  useEffect(() => {
    if (sections.length > 0 && !sections.some((section) => section.id === activeSection)) {
      setActiveSection(sections[0].id)
    }
  }, [sections, activeSection])

  // 初始目标区块可能在设置异步加载完成后才挂载，渲染出对应 section 后再滚动定位一次
  useEffect(() => {
    if (initialScrollDoneRef.current || !initialSection || loading) return
    if (!sections.some((section) => section.id === initialSection)) return
    initialScrollDoneRef.current = true
    document.getElementById(`settings-section-${initialSection}`)?.scrollIntoView({ block: 'start' })
  }, [sections, initialSection, loading])

  function handleScroll() {
    const container = bodyRef.current
    if (!container || sections.length === 0) return
    const containerTop = container.getBoundingClientRect().top
    let current = sections[0].id
    for (const section of sections) {
      const element = document.getElementById(`settings-section-${section.id}`)
      if (element && element.getBoundingClientRect().top - containerTop <= 120) current = section.id
    }
    setActiveSection((previous) => (previous === current ? previous : current))
  }

  return (
    <div className="settings-page" id="settings-page" aria-labelledby="settings-title">
      <header className="settings-page-topbar">
        <button type="button" className="button settings-back-button" aria-label="关闭设置" onClick={requestClose}>
          <Icon name="arrowLeft" /> 返回货品管理
        </button>
        <span className="settings-page-shortcut"><kbd>Esc</kbd>返回工作区</span>
      </header>
      <div className={`settings-page-layout ${withNavigation ? 'with-navigation' : ''}`}>
        {withNavigation ? (
          <aside className="settings-page-sidebar">
            <div className="settings-page-intro">
              <h1 id="settings-title" ref={titleRef} tabIndex={-1}>全局设置</h1>
              <p>管理此设备上的应用偏好</p>
            </div>
            <nav className="settings-page-nav" aria-label="设置区块">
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
          </aside>
        ) : null}
        <div className="settings-page-body" ref={bodyRef} aria-busy={loading} onScroll={handleScroll}>
          <div className="settings-page-container">
            {!withNavigation && (
              <div className="settings-page-intro single">
                <h1 id="settings-title" ref={titleRef} tabIndex={-1}>全局设置</h1>
                <p>管理此设备上的应用偏好</p>
              </div>
            )}
            {loading && settings === null ? (
              <div className="settings-status" role="status"><span className="loading-spinner" aria-hidden="true" />正在加载设置…</div>
            ) : loadError && settings === null ? (
              <div className="settings-status" role="alert">
                <p>{loadError}</p>
                <button type="button" className="button" onClick={() => void refresh()}>重新加载</button>
              </div>
            ) : sections.length === 0 ? (
              <div className="settings-status">暂无可用的设置项</div>
            ) : sections.map(({ id, title, description, Component }) => (
              <section className="settings-section" id={`settings-section-${id}`} aria-labelledby={`settings-section-title-${id}`} key={id}>
                <header>
                  <h2 id={`settings-section-title-${id}`}>{title}</h2>
                  {description && <p>{description}</p>}
                </header>
                <UnsavedChangesContext.Provider value={registerGuard}>
                  <Component />
                </UnsavedChangesContext.Provider>
              </section>
            ))}
          </div>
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
    </div>
  )
}
