import { OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError, stripIpcErrorPrefix } from '@ims/contracts'

/** 跨 IPC 异常去掉 Electron 包装前缀后展示；非 Error 对象或空消息回退到 fallback。 */
export function extractSwitchErrorMessage(cause: unknown, fallback: string): string {
  if (!cause || typeof cause !== 'object' || typeof (cause as { message?: unknown }).message !== 'string') return fallback
  const message = stripIpcErrorPrefix((cause as { message: string }).message).trim()
  return message || fallback
}

export interface SaveErrorView {
  readonly message: string
  readonly unknownOutcome: boolean
}

/** 保存失败错误映射：写入结果未知优先展示固定核对提示，普通失败保留可重试文案。 */
export function mapSaveError(cause: unknown): SaveErrorView {
  if (isOutcomeUnknownError(cause)) return { message: OUTCOME_UNKNOWN_MESSAGE, unknownOutcome: true }
  return { message: '保存失败，请重试', unknownOutcome: false }
}

export function mapImportError(cause: unknown): string {
  return isOutcomeUnknownError(cause) ? OUTCOME_UNKNOWN_MESSAGE : '导入失败，请重试'
}

/** 业务校验失败消息对应的字段聚焦选择器（纯映射，不直接访问 DOM）。 */
export function goodsErrorFocusSelector(message: string): string | null {
  if (message.includes('货号')) return 'input[aria-label="货号"]'
  if (message.includes('颜色编码')) return '[data-color-key] input[aria-label="颜色编码"]'
  return null
}
