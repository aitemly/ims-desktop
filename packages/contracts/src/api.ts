import { DATA_SOURCE_ERROR_CODES, isDataSourceTransitionReadError } from './data-source.ts'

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

export type AuthResult<T> = ApiResult<T>
export type SettingsResult<T> = ApiResult<T>

export const OUTCOME_UNKNOWN_CODE = 'OUTCOME_UNKNOWN'
export const OUTCOME_UNKNOWN_MESSAGE = '远端写入结果未确认，请恢复连接并刷新列表核对，确认前请勿重复提交'

/**
 * 判断直连或跨 IPC 抛出的错误是否为写入结果未知。
 * Electron IPC 只保留 message，因此同时识别 code、对象 message 与纯字符串 message。
 */
export function isOutcomeUnknownError(value: unknown): boolean {
  if (!value) return false
  if (typeof value === 'string') {
    return value.includes(OUTCOME_UNKNOWN_CODE) || value.includes('远端写入结果未确认')
  }
  if (typeof value !== 'object') return false
  const record = value as { code?: unknown; message?: unknown }
  if (record.code === OUTCOME_UNKNOWN_CODE) return true
  return typeof record.message === 'string' && isOutcomeUnknownError(record.message)
}

/**
 * 面向 UI / 统一 Adapter 的结构化错误。
 * `outcomeKnown === false` 表示写入结果未知，调用方只能核对，禁止自动重放。
 */
export interface ContractError {
  readonly code: string
  readonly message: string
  readonly path?: string
  readonly requestId?: string
  readonly outcomeKnown: boolean
}

export type ContractResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ContractError }

const IPC_METHOD_PREFIX = /^Error invoking remote method '[^']+':\s*/
const CLASS_WRAPPER_PREFIX = /^(?:Error|DataSourceError):\s*/

/** 去除 Electron IPC 包装前缀（可能多层嵌套），保留业务可读提示。 */
export function stripIpcErrorPrefix(message: string): string {
  let result = message
  for (let guard = 0; guard < 8; guard += 1) {
    const before = result
    result = result.replace(IPC_METHOD_PREFIX, '')
    result = result.replace(CLASS_WRAPPER_PREFIX, '')
    if (result === before) break
  }
  return result
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** 将未知异常（Error、字符串、IPC 错误对象、ApiFailure.error 等）归一为 ContractError。 */
export function toContractError(
  cause: unknown,
  fallback?: { readonly code?: string; readonly message?: string }
): ContractError {
  const record = cause !== null && typeof cause === 'object' ? cause as Record<string, unknown> : undefined
  const nested = record?.error !== null && typeof record?.error === 'object'
    ? record.error as Record<string, unknown>
    : undefined

  const rawMessage = firstNonEmptyString(
    cause instanceof Error ? cause.message : undefined,
    typeof cause === 'string' ? cause : undefined,
    record?.message,
    nested?.message,
    fallback?.message
  ) ?? '操作失败，请稍后重试'
  const cleanMessage = stripIpcErrorPrefix(rawMessage)

  const outcomeUnknown = isOutcomeUnknownError(cause) || isOutcomeUnknownError(cleanMessage)
  const rawCode = firstNonEmptyString(record?.code, nested?.code)
  const transitionError = isDataSourceTransitionReadError(
    record ? { ...record, message: `${rawMessage}\n${cleanMessage}` } : cleanMessage
  ) || isDataSourceTransitionReadError({ message: cleanMessage })

  let code: string
  if (outcomeUnknown) {
    code = OUTCOME_UNKNOWN_CODE
  } else if (rawCode && rawCode !== 'Error' && rawCode !== 'DataSourceError') {
    code = rawCode
  } else {
    const matchedDataSourceCode = DATA_SOURCE_ERROR_CODES.find((item) => rawMessage.includes(item) || cleanMessage.includes(item))
    if (matchedDataSourceCode) code = matchedDataSourceCode
    else if (transitionError) code = 'DATA_SOURCE_BUSY'
    else if (cleanMessage.includes('UNAUTHENTICATED')) code = 'UNAUTHENTICATED'
    else code = fallback?.code ?? 'OPERATION_FAILED'
  }

  const path = firstNonEmptyString(record?.path, nested?.path)
  const requestId = firstNonEmptyString(record?.requestId, nested?.requestId)
  const displayMessage = code === 'UNAUTHENTICATED'
    ? cleanMessage.replace(/^UNAUTHENTICATED:\s*/, '')
    : cleanMessage
  return {
    code,
    message: displayMessage,
    outcomeKnown: !outcomeUnknown && code !== OUTCOME_UNKNOWN_CODE,
    ...(path !== undefined ? { path } : {}),
    ...(requestId !== undefined ? { requestId } : {})
  }
}

/** 兼容 `ApiResult<T>` 与 `RemoteResult<T>`（`{ ok: true, value } | { ok: false, error }`）转换。 */
export function fromApiResult<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly path?: string; readonly requestId?: string } }
): ContractResult<T> {
  if (result.ok) return { ok: true, value: result.value }
  return { ok: false, error: toContractError(result.error) }
}

export function fromRemoteResult<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly path?: string; readonly requestId?: string } }
): ContractResult<T> {
  return fromApiResult(result)
}

/** 兼容 `{ ok: true, value } | { ok: false, message }`（导入导出等 TransferResult）。 */
export function fromTransferResult<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string },
  fallbackCode = 'TRANSFER_FAILED'
): ContractResult<T> {
  if (result.ok) return { ok: true, value: result.value }
  return { ok: false, error: toContractError({ message: result.message }, { code: fallbackCode }) }
}

export function toApiFailure(error: ContractError, fallbackCode: ApiErrorCode = 'INVALID_INPUT'): ApiFailure {
  return {
    ok: false,
    error: {
      code: (API_ERROR_CODES as readonly string[]).includes(error.code) ? (error.code as ApiErrorCode) : fallbackCode,
      message: error.message,
      ...(error.path !== undefined ? { path: error.path } : {})
    }
  }
}

export async function runAsContractResult<T>(
  run: () => Promise<T> | T,
  fallback?: { readonly code?: string; readonly message?: string }
): Promise<ContractResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (cause) {
    return { ok: false, error: toContractError(cause, fallback) }
  }
}
