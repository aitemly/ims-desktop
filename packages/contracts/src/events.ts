import type { AuthState } from './auth.ts'
import type { DataSourceState, SwitchPrecheckRequest } from './data-source.ts'
import type { MigrationState } from './migration.ts'
import type { RemoteConnectionState } from './remote.ts'
import type { AppSettings } from './settings.ts'
import type { UpdateState } from './update.ts'

export type Unsubscribe = () => void

/**
 * 传输无关的领域事件名（区别于 Electron 通道字符串）。
 * 桌面宿主适配器负责将通道推送映射到这些事件，浏览器适配器可映射到内存或 Mock 事件源。
 */
export interface AdapterEventMap {
  'auth.stateChanged': AuthState
  'settings.changed': AppSettings
  'dataSource.changed': DataSourceState
  'dataSource.switchPrecheck': SwitchPrecheckRequest
  'remote.stateChanged': RemoteConnectionState
  'migration.changed': MigrationState
  'update.changed': UpdateState
}

export type AdapterEventName = keyof AdapterEventMap
export type EventListener<E extends AdapterEventName> = (payload: AdapterEventMap[E]) => void
export type EventSubscriber = <E extends AdapterEventName>(event: E, listener: EventListener<E>) => Unsubscribe

export interface SubscriptionGroup {
  /** 登记一个取消订阅函数；返回可单独移除本次订阅的取消函数 */
  readonly add: (unsubscribe: Unsubscribe) => Unsubscribe
  /** 取消全部已登记订阅；重复调用幂等 */
  readonly dispose: () => void
  readonly size: number
}

/** 用于 Provider / 页面生命周期统一清理多个订阅，保证每个订阅最多取消一次。 */
export function createSubscriptionGroup(): SubscriptionGroup {
  const active = new Set<Unsubscribe>()
  return {
    add(unsubscribe) {
      let called = false
      const once = () => {
        if (called) return
        called = true
        active.delete(once)
        unsubscribe()
      }
      active.add(once)
      return once
    },
    dispose() {
      const snapshot = [...active]
      active.clear()
      for (const unsubscribe of snapshot) {
        try { unsubscribe() } catch { /* 单个订阅清理失败不阻断其余订阅清理 */ }
      }
    },
    get size() {
      return active.size
    }
  }
}
