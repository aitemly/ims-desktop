import type { GoodsBridge } from '../../shared/goods'
import type { RuntimeBridge } from '../../shared/runtime'
import type { GoodsTransferBridge } from '../../shared/goods-transfer'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
    readonly goodsApi: GoodsBridge
    readonly goodsTransferApi: GoodsTransferBridge
  }
}

export {}
