import type { MigrationService } from './service'
import { protectedHandle } from '../auth-guard'
import { MIGRATION_CHANNELS } from '../../shared/migration'

export function registerMigrationHandlers(service: MigrationService): void {
  protectedHandle(MIGRATION_CHANNELS.getState, () => service.getState())
  protectedHandle(MIGRATION_CHANNELS.precheck, () => service.precheck())
  protectedHandle(MIGRATION_CHANNELS.start, () => service.start())
  protectedHandle(MIGRATION_CHANNELS.cancel, () => service.cancel())
  protectedHandle(MIGRATION_CHANNELS.reconcile, () => service.reconcile())
  protectedHandle(MIGRATION_CHANNELS.abandonBatch, (_event, batchId: unknown) =>
    service.abandonBatch(typeof batchId === 'string' ? batchId : ''))
}
