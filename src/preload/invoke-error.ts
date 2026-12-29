const IPC_METHOD_PREFIX = /^Error invoking remote method '[^']+':\s*/
const CLASS_WRAPPER_PREFIX = /^(?:Error|DataSourceError):\s*/

/** 唯一剥离 Electron ipcRenderer.invoke 错误包装前缀的位置（桌面通信层专用，不属于业务契约或 UI）。 */
export function stripElectronInvokePrefix(message: string): string {
  let result = message
  for (let guard = 0; guard < 8; guard += 1) {
    const before = result
    result = result.replace(IPC_METHOD_PREFIX, '')
    result = result.replace(CLASS_WRAPPER_PREFIX, '')
    if (result === before) break
  }
  return result
}

/**
 * 将 ipcRenderer.invoke 的拒绝原因归一化为可克隆的普通对象。
 * 在桌面通信边界一次性完成前缀剥离与已知错误码提取，后续 UI 与契约层只读取结构化 code/message。
 */
export function normalizeInvokeError(cause: unknown): { code?: string; message: string } {
  const record = cause !== null && typeof cause === 'object' ? cause as Record<string, unknown> : undefined
  const rawMessage = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : typeof record?.message === 'string' ? record.message : String(cause ?? '')
  let message = stripElectronInvokePrefix(rawMessage)

  const prefix = /^([A-Z][A-Z0-9_]+):\s*/.exec(message)
  const code = prefix?.[1] ?? (typeof record?.code === 'string' ? record.code : undefined)
  if (prefix) message = message.slice(prefix[0].length)

  // contextBridge 复制 Error 时会丢弃自定义字段，普通对象能保留错误码。
  return code ? { code, message } : new Error(message)
}
