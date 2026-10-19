import type { GoodsBridge } from '../../shared/goods'
import type { RuntimeBridge } from '../../shared/runtime'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
    readonly goodsApi: GoodsBridge
  }
}

export {}
