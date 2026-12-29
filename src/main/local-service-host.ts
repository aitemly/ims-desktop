import { app } from 'electron'
import { resolve } from 'node:path'
import { createLocalService, type LocalService } from '@ims/local-service'

/**
 * 宿主侧本地服务实例引用（生产单实例，由 LocalService 拥有数据库连接与撤销状态）。
 * 首次本地访问前不会创建数据库连接；若宿主数据目录变化（测试隔离场景）则先关闭旧实例再为新目录创建新实例。
 * Task 08 将把 LocalService 移入独立子进程。
 */
let defaultService: LocalService | null = null

export function getDefaultLocalService(): LocalService {
  const dir = resolve(app.getPath('userData'))
  if (!defaultService || defaultService.dataDir !== dir) {
    if (defaultService?.isOpen) defaultService.close()
    defaultService = createLocalService({ dataDir: dir })
  }
  return defaultService
}

/** 只读取已存在的宿主实例引用，绝不因查询状态或关闭流程而创建实例 */
export function peekDefaultLocalService(): LocalService | null {
  return defaultService
}
