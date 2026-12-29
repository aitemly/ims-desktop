import { DATA_SOURCE_ERROR_CODES } from '@ims/contracts'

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
 * 将 ipcRenderer.invoke 的拒绝原因归一化为带结构化 code 字段的 Error：
 * 在桌面通信边界一次性完成前缀剥离与已知错误码提取，后续 UI 与契约转换器只读取结构化 code/message。
 */
export function normalizeInvokeError(cause: unknown): Error {
  const record = cause !== null && typeof cause === 'object' ? cause as Record<string, unknown> : undefined
  const rawMessage = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : typeof record?.message === 'string' ? record.message : String(cause ?? '')
  let message = stripElectronInvokePrefix(rawMessage)

  const rawCode = record && typeof record.code === 'string' && record.code !== 'Error' && record.code !== 'DataSourceError' ? record.code : undefined
  let code: string | undefined = rawCode
  if (!code && (message.includes('OUTCOME_UNKNOWN') || message.includes('写入结果未确认'))) {
    code = 'OUTCOME_UNKNOWN'
  }
  if (!code) {
    code = DATA_SOURCE_ERROR_CODES.find((item) => message.includes(item))
  }
  if (!code && message.includes('UNAUTHENTICATED')) code = 'UNAUTHENTICATED'
  if (code === 'UNAUTHENTICATED') message = message.replace(/^UNAUTHENTICATED:\s*/, '')

  const normalized = new Error(message) as Error & { code?: string; cause?: unknown }
  if (code) normalized.code = code
  if (cause instanceof Error) normalized.cause = cause
  return normalized
}
