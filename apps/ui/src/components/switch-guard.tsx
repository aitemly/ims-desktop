import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useAdapter } from '../context/adapter'

export type SwitchGuard = () => string | null

/**
 * 当前窗口的切换阻塞项注册表：同步读取各组件 ref 中的最新状态。
 * 组件未挂载时不会注册；卸载后必须清理，避免已关闭弹窗继续阻塞切换。
 */
export class SwitchGuardRegistry {
  private readonly guards = new Map<string, SwitchGuard>()

  register(id: string, guard: SwitchGuard): () => void {
    this.guards.set(id, guard)
    return () => {
      if (this.guards.get(id) === guard) this.guards.delete(id)
    }
  }

  collectBlockers(): string[] {
    const blockers: string[] = []
    for (const guard of this.guards.values()) {
      try {
        const blocker = guard()
        if (typeof blocker === 'string' && blocker.trim()) blockers.push(blocker.trim())
      } catch {
        // 读取脏状态异常时宁可阻止切换，也不能默认用户没有未保存内容
        blockers.push('有窗口编辑状态未能确认，请先关闭相关窗口后重试')
      }
    }
    return [...new Set(blockers)]
  }
}

const defaultRegistry = new SwitchGuardRegistry()

interface SwitchGuardContextValue {
  registerSwitchGuard: (id: string, guard: SwitchGuard) => () => void
}

const SwitchGuardContext = createContext<SwitchGuardContextValue>({
  registerSwitchGuard: (id, guard) => defaultRegistry.register(id, guard)
})

/**
 * 每个窗口挂载一次（置于 AuthGate/WorkspaceGate 之外）：
 * 登录页或远端状态页没有业务弹窗时也会立即回复空阻塞列表，不会拖到 10 秒超时。
 */
export function SwitchGuardProvider({ children }: { children: ReactNode }) {
  const adapter = useAdapter()
  const registryRef = useRef<SwitchGuardRegistry | null>(null)
  if (registryRef.current === null) registryRef.current = new SwitchGuardRegistry()

  useEffect(() => {
    const registry = registryRef.current!
    const api = adapter.business.dataSource
    if (!api?.onSwitchPrecheck) return
    const unsubscribe = api.onSwitchPrecheck((request) => {
      const blockers = registry.collectBlockers()
      void Promise.resolve(api.replySwitchPrecheck?.({ switchRequestId: request.switchRequestId, blockers }))
        .catch(() => {
          // 窗口可能正在关闭；主进程对窗口销毁或超时会自行收尾
        })
    })
    return unsubscribe
  }, [])

  const value = useMemo<SwitchGuardContextValue>(() => ({
    registerSwitchGuard: (id, guard) => registryRef.current!.register(id, guard)
  }), [])

  return <SwitchGuardContext.Provider value={value}>{children}</SwitchGuardContext.Provider>
}

/** 注册切换阻塞项：传字符串（null 表示不阻塞）或返回字符串/null 的同步函数（用于非响应式 ref 集合） */
export function useSwitchGuard(guard: string | null | (() => string | null)): void {
  const { registerSwitchGuard } = useContext(SwitchGuardContext)
  const latestRef = useRef(guard)
  latestRef.current = guard
  const idRef = useRef(`switch-guard-${Math.random().toString(36).slice(2)}`)

  useEffect(() => registerSwitchGuard(idRef.current, () => {
    const current = latestRef.current
    return typeof current === 'function' ? current() : current
  }), [registerSwitchGuard])
}
