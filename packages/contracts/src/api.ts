export const API_ERROR_CODES = [
  'INVALID_INPUT',
  'UNKNOWN_SECTION',
  'UNKNOWN_FIELD',
  'READ_ONLY_FIELD',
  'CREDENTIALS_NOT_SET',
  'INVALID_CREDENTIALS',
  'PASSWORD_MISMATCH',
  'PASSWORD_UNCHANGED',
  'UNAUTHENTICATED',
  'LOGIN_DISABLED',
  'UPDATE_UNAVAILABLE'
] as const

export type ApiErrorCode = typeof API_ERROR_CODES[number]

export interface ApiFailure {
  ok: false
  error: { code: ApiErrorCode; message: string; path?: string }
}

export type ApiResult<T> = { ok: true; value: T } | ApiFailure

export const OUTCOME_UNKNOWN_CODE = 'OUTCOME_UNKNOWN'
export const OUTCOME_UNKNOWN_MESSAGE = '写入结果未确认，请恢复连接并刷新列表核对，确认前请勿重复提交'

export function isOutcomeUnknownError(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'code' in value && value.code === OUTCOME_UNKNOWN_CODE
}
