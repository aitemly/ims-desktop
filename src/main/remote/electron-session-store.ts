import { app, safeStorage } from 'electron'
import { RemoteSessionStore } from './session-store'

/** 必须在 app ready 之后创建：safeStorage 的可用性依赖 Electron 初始化完成。 */
export function createElectronRemoteSessionStore(): RemoteSessionStore {
  // IMS_REMOTE_SESSION_PERSISTENCE=memory：无头自动化/隔离测试环境显式选择“仅内存会话”策略，
  // 避免未签名临时构建调用 macOS Keychain 触发系统授权弹窗阻塞主进程。默认（未设置）仍使用 safeStorage。
  // 内存模式复用 RemoteSessionStore 既有的安全降级路径：sessionPersistence 报告 memory-only，绝不落明文文件。
  const memoryOnly = process.env.IMS_REMOTE_SESSION_PERSISTENCE === 'memory'
  const secureStorage = memoryOnly
    ? {
        isEncryptionAvailable: () => false,
        encryptString: () => { throw new Error('memory-only session policy') },
        decryptString: () => { throw new Error('memory-only session policy') }
      }
    : safeStorage
  return new RemoteSessionStore({
    directory: app.getPath('userData'),
    secureStorage
  })
}
