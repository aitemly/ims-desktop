import type { ProductBridge } from '../../shared/products'
import type { RuntimeBridge } from '../../shared/runtime'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
    readonly productApi: ProductBridge
  }
}

export {}
