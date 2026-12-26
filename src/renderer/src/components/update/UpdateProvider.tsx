import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApiResult } from '../../../../shared/api'
import type { UpdateState } from '../../../../shared/update'

interface UpdateContextValue {
  state: UpdateState | null
  dismissedVersion: string | null
  refresh(): Promise<void>
  check(): Promise<ApiResult<UpdateState>>
  download(): Promise<ApiResult<UpdateState>>
  install(): Promise<ApiResult<null>>
  openReleasePage(): Promise<ApiResult<null>>
  dismiss(version: string | null): void
}

const UpdateContext = createContext<UpdateContextValue | null>(null)

export function useUpdate(): UpdateContextValue {
  const value = useContext(UpdateContext)
  if (!value) throw new Error('useUpdate must be used inside UpdateProvider')
  return value
}

export function UpdateProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<UpdateState | null>(null)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null)
  const revisionRef = useRef(0)

  const applyPushed = useCallback((next: UpdateState) => {
    revisionRef.current += 1
    setState(next)
    // 新版本号重新允许提示（之前忽略的提示不影响更新版本）
    setDismissedVersion((dismissed) => (next.availableVersion && next.availableVersion !== dismissed ? null : dismissed))
  }, [])

  useEffect(() => {
    const unsubscribe = window.updateApi.onChanged(applyPushed)
    const revision = revisionRef.current
    window.updateApi.getState().then((result) => {
      if (revisionRef.current !== revision) return
      if (result.ok) setState(result.value)
    }).catch((cause: unknown) => {
      console.error('Failed to load update state:', cause)
    })
    return () => {
      revisionRef.current += 1
      unsubscribe()
    }
  }, [applyPushed])

  const refresh = useCallback(async () => {
    const result = await window.updateApi.getState()
    if (result.ok) setState(result.value)
  }, [])

  const check = useCallback(() => window.updateApi.check(), [])
  const download = useCallback(() => window.updateApi.download(), [])
  const install = useCallback(() => window.updateApi.install(), [])
  const openReleasePage = useCallback(() => window.updateApi.openReleasePage(), [])
  const dismiss = useCallback((version: string | null) => setDismissedVersion(version), [])

  const value = useMemo<UpdateContextValue>(() => ({
    state,
    dismissedVersion,
    refresh,
    check,
    download,
    install,
    openReleasePage,
    dismiss
  }), [state, dismissedVersion, refresh, check, download, install, openReleasePage, dismiss])

  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`
}
