import type { ServiceCapabilities } from './capabilities.ts'

export type DataSource = 'local' | 'remote'

export const DATA_SOURCE_ERROR_CODES = [
  'INVALID_DATA_SOURCE',
  'DATA_SOURCE_BUSY',
  'REMOTE_DATA_UNAVAILABLE',
  'STALE_DATA_SOURCE',
  'DATA_SOURCE_SWITCH_FAILED',
  'DATA_SOURCE_SWITCH_TIMEOUT',
  'DATA_SOURCE_PRECHECK_TIMEOUT',
  'REMOTE_IMPORT_UNAVAILABLE',
  'LOCAL_DATA_UNAVAILABLE',
  'DATA_SOURCE_UNSELECTED',
  'UNDO_UNAVAILABLE'
] as const

/** 切换与调度失败使用的类型化错误码；业务校验错误仍沿用既有返回形状 */
export type DataSourceErrorCode = typeof DATA_SOURCE_ERROR_CODES[number]

export type DataSourcePhase = 'idle' | 'checking' | 'draining' | 'committing'

/** 判断跨 IPC 或直连抛出的错误是否为切换屏障拒绝或世代过期读取（兼容 code 与历史提示语） */
export function isDataSourceTransitionReadError(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const record = value as { code?: unknown; message?: unknown }
  if (record.code === 'STALE_DATA_SOURCE' || record.code === 'DATA_SOURCE_BUSY') return true
  if (typeof record.message !== 'string') return false
  return record.message.includes('STALE_DATA_SOURCE') ||
    record.message.includes('DATA_SOURCE_BUSY') ||
    record.message.includes('数据源已切换，请重新加载') ||
    record.message.includes('正在切换数据源，请稍后重试')
}

export function isDataSource(value: unknown): value is DataSource {
  return value === 'local' || value === 'remote'
}

export interface DataSourceState {
  /** 当前选中数据源；null 表示尚未做出选择（显式无选择状态，绝不隐式回退为 local） */
  readonly active: DataSource | null
  /** 每次成功切换 +1；旧世代的读取结果据此作废 */
  readonly generation: number
  readonly transitioning: boolean
  readonly phase: DataSourcePhase
  readonly availableSources: { readonly local: boolean; readonly remote: boolean }
  /** 当前活动且可用数据源的能力集；无选择或所选后端缺失时全部 false */
  readonly capabilities: ServiceCapabilities
  /** 每个工作区（世代）唯一；远端撤销上下文以此隔离 */
  readonly undoContextId: string
  /** 尚未确认的远端写入（OUTCOME_UNKNOWN）累计次数，提示用户核对而非盲目重试 */
  readonly unknownOutcomeCount: number
}

export interface DataSourceSwitchInput {
  readonly target: DataSource
}

export interface SwitchPrecheckRequest {
  readonly switchRequestId: string
  readonly target: DataSource
}

export interface SwitchPrecheckReply {
  readonly switchRequestId: string
  readonly blockers: readonly string[]
}

export type SwitchPrecheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'blocked'; readonly blockers: string[] }
  | { readonly ok: false; readonly reason: 'timeout' }

export function formatPrecheckBlockers(blockers: readonly string[]): string {
  const list = blockers.length > 0 ? blockers : ['窗口存在未确认的操作']
  return `存在未保存或未完成的操作，无法切换数据源：\n${list.map((item) => `· ${item}`).join('\n')}`
}
