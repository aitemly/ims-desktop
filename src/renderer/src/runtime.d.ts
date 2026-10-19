import type { RuntimeBridge } from '../../shared/runtime'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
  }
}

export {}
