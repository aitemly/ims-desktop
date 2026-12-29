import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApiResult } from '@ims/contracts'
import type { DisableLoginRequest, SetCredentialsRequest } from '@ims/contracts'
import type { AppSettings, SettingsMutation, SettingsPatch } from '@ims/contracts'
import { useAuthState } from '../AuthGate'
import { useAdapter } from '../../context/adapter'

interface SettingsContextValue {
  settings: AppSettings | null
  loading: boolean
  loadError: string | null
  refresh(): Promise<void>
  update(patch: SettingsPatch): Promise<ApiResult<SettingsMutation>>
  setCredentials(input: SetCredentialsRequest): Promise<ApiResult<SettingsMutation>>
  disableLogin(input: DisableLoginRequest): Promise<ApiResult<SettingsMutation>>
}

interface SettingsPanelContextValue {
  isOpen: boolean
  requestedSection: string | null
  open(sectionId?: string | unknown): void
  close(): void
}

const SettingsContext = createContext<SettingsContextValue | null>(null)
const SettingsPanelContext = createContext<SettingsPanelContextValue | null>(null)

export function useSettings(): SettingsContextValue {
  const value = useContext(SettingsContext)
  if (!value) throw new Error('useSettings must be used inside SettingsProvider')
  return value
}

export function useSettingsPanel(): SettingsPanelContextValue {
  const value = useContext(SettingsPanelContext)
  if (!value) throw new Error('useSettingsPanel must be used inside SettingsProvider')
  return value
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const adapter = useAdapter()
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isOpen, setIsOpen] = useState(false)
  const [requestedSection, setRequestedSection] = useState<string | null>(null)
  const queryRevision = useRef(0)

  const refresh = useCallback(async () => {
    const revision = ++queryRevision.current
    setLoading(true)
    setLoadError(null)
    try {
      const result = await adapter.platform.settings.get()
      if (queryRevision.current !== revision) return
      if (result.ok) setSettings(result.value)
      else setLoadError(result.error.message)
    } catch (cause) {
      if (queryRevision.current !== revision) return
      console.error('Failed to load settings:', cause)
      setLoadError('加载设置失败，请重试')
    } finally {
      if (queryRevision.current === revision) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const unsubscribe = adapter.platform.settings.onChanged((next) => {
      // 推送可能早于首次查询返回，旧查询不能覆盖新快照。
      queryRevision.current += 1
      setSettings(next)
      setLoading(false)
      setLoadError(null)
    })
    void refresh()
    return () => {
      queryRevision.current += 1
      unsubscribe()
    }
  }, [refresh])

  const open = useCallback((sectionId?: string | unknown) => {
    // 直接作为 onClick 处理器传入时会收到 MouseEvent，需忽略非字符串参数
    setRequestedSection(typeof sectionId === 'string' ? sectionId : null)
    setIsOpen(true)
  }, [])
  const close = useCallback(() => {
    setRequestedSection(null)
    setIsOpen(false)
  }, [])

  // Cmd/Ctrl + , 打开独立设置页；模态框打开时不抢占其键盘交互
  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key !== ',') return
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return
      event.preventDefault()
      setIsOpen(true)
    }
    window.addEventListener('keydown', handleKeydown)
    return () => window.removeEventListener('keydown', handleKeydown)
  }, [])
  const { applyState } = useAuthState()
  const update = useCallback(async (patch: SettingsPatch) => {
    const result = await adapter.platform.settings.update(patch)
    if (result.ok) {
      setSettings(result.value.settings)
      applyState(result.value.auth)
    } else if (result.error.code === 'UNAUTHENTICATED') {
      close()
    }
    return result
  }, [applyState, close])
  const setCredentials = useCallback(async (input: SetCredentialsRequest) => {
    const result = await adapter.platform.auth.setCredentials(input)
    if (result.ok) {
      setSettings(result.value.settings)
      applyState(result.value.auth)
    } else if (result.error.code === 'UNAUTHENTICATED') {
      close()
    }
    return result
  }, [applyState, close])
  const disableLogin = useCallback(async (input: DisableLoginRequest) => {
    const result = await adapter.platform.auth.disableLogin(input)
    if (result.ok) {
      setSettings(result.value.settings)
      applyState(result.value.auth)
    } else if (result.error.code === 'UNAUTHENTICATED') {
      close()
    }
    return result
  }, [applyState, close])
  const contextValue = useMemo<SettingsContextValue>(() => ({
    settings, loading, loadError, refresh, update, setCredentials, disableLogin
  }), [settings, loading, loadError, refresh, update, setCredentials, disableLogin])
  const panelContextValue = useMemo<SettingsPanelContextValue>(
    () => ({ isOpen, requestedSection, open, close }),
    [isOpen, requestedSection, open, close]
  )
  return (
    <SettingsContext.Provider value={contextValue}>
      <SettingsPanelContext.Provider value={panelContextValue}>
        {children}
      </SettingsPanelContext.Provider>
    </SettingsContext.Provider>
  )
}
