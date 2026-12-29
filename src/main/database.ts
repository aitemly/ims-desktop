import type { DatabaseSync } from 'node:sqlite'
import { getDefaultLocalService, peekDefaultLocalService } from './local-service-host'

export interface DatabaseInfo {
  filePath: string
  schemaVersion: number
}

/**
 * 兼容宿主包装：业务库连接与迁移全部由 LocalService 实例拥有（单写入连接）。
 * 剩余传输/迁移读取直连将在 Task 07 清理；Task 08 将移除同进程路径。
 */
export function initializeDatabase(): DatabaseInfo {
  const info = getDefaultLocalService().initialize()
  return { filePath: info.filePath, schemaVersion: info.schemaVersion }
}

export function getDatabase(): DatabaseSync {
  const service = getDefaultLocalService()
  service.initialize()
  return service.database
}

export function closeDatabase(): void {
  peekDefaultLocalService()?.close()
}

export function isBusinessDatabaseOpen(): boolean {
  return peekDefaultLocalService()?.isOpen ?? false
}
