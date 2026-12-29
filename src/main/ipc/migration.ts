import type { MigrationClient, MigrationState } from '@ims/contracts'
import { protectedHandle } from '../auth-guard'
import { MIGRATION_CHANNELS as MC } from './channels'

export interface MigrationCoordinator extends Omit<MigrationClient, 'onChanged'> {
  switchBlockReason(): Promise<string | null>
}

export function registerMigrationHandlers(service?: MigrationCoordinator): void {
  protectedHandle(MC.getState, async () => {
    if (service) return service.getState()
    return {
      phase: 'idle', batchId: null, expectedGoodsCount: 0, expectedColorCount: 0, expectedImageCount: 0,
      totalChunks: 0, uploadedChunks: 0, uploadedImages: 0, percent: 0, errorCode: null, errorMessage: null,
      canResume: false, switchBlocked: false, running: false, result: null, updatedAt: new Date().toISOString()
    } satisfies MigrationState
  })
  const unavailable = { ok: false, code: 'LOCAL_DATA_UNAVAILABLE', message: '未启用本地服务，无法执行首次迁移' }
  protectedHandle(MC.precheck, () => service?.precheck() ?? unavailable)
  protectedHandle(MC.start, () => service?.start() ?? unavailable)
  protectedHandle(MC.cancel, () => service?.cancel() ?? unavailable)
  protectedHandle(MC.reconcile, () => service?.reconcile() ?? unavailable)
  protectedHandle(MC.abandonBatch, (_event, id: unknown) => service?.abandonBatch(typeof id === 'string' ? id : '') ?? unavailable)
}
