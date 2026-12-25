/**
 * 数据源切换的共享契约。
 *
 * 路由只由主进程裁决：Renderer 只能读取状态并发起切换，
 * 业务请求（`goods:*`）不接受调用方自报的数据源。
 * 本阶段只提供本地数据访问；远端后端未注入前，生产环境不会暴露可切换的远端。
 */
export type DataSource = 'local' | 'remote'

export const DATA_SOURCE_CHANNELS = {
  getState: 'dataSource:get-state',
  switch: 'dataSource:switch',
  changed: 'dataSource:changed',
  acknowledgeUnknown: 'dataSource:acknowledge-unknown',
  precheck: 'dataSource:switch-precheck',
  precheckReply: 'dataSource:switch-precheck-reply'
} as const

/** 切换与调度失败使用的类型化错误码；业务校验错误仍沿用既有返回形状 */
export type DataSourceErrorCode =
  | 'INVALID_DATA_SOURCE' // 目标不是已知的数据源
  | 'DATA_SOURCE_BUSY' // 正在切换或有窗口存在切换阻塞项
  | 'REMOTE_DATA_UNAVAILABLE' // 目标数据源没有可用的数据访问实现
  | 'STALE_DATA_SOURCE' // 结果来自切换前的世代或读取已被切换取消
  | 'DATA_SOURCE_SWITCH_FAILED' // 切换结果未能持久化，保持原状态
  | 'DATA_SOURCE_SWITCH_TIMEOUT' // 在途写入在限定时间内未结束，放弃本次切换但保留原源写入
  | 'DATA_SOURCE_PRECHECK_TIMEOUT' // 窗口预检查超时未回复，放弃本次切换
  | 'REMOTE_IMPORT_UNAVAILABLE' // 当前数据源暂不支持远端 Excel 导入确认，拒绝而非写入本地

export type DataSourcePhase = 'idle' | 'checking' | 'draining' | 'committing'

/** 切换期间被屏障拒绝或随世代取消的读错误（跨 IPC 后按 code 或固定提示语识别） */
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
  readonly active: DataSource
  /** 每次成功切换 +1；旧世代的读取结果据此作废 */
  readonly generation: number
  readonly transitioning: boolean
  readonly phase: DataSourcePhase
  readonly availableSources: { readonly local: boolean; readonly remote: boolean }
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

export interface DataSourceBridge {
  getState(): Promise<DataSourceState>
  /** 切换失败时抛出带 `code` 的错误，当前数据源保持不变 */
  switch(input: DataSourceSwitchInput): Promise<DataSourceState>
  onChanged(listener: (state: DataSourceState) => void): () => void
  /** 清除“写入结果未知”警告计数；不修改数据源或重发请求 */
  acknowledgeUnknownOutcomes(): Promise<DataSourceState>
  /** 主进程发起多窗口切换预检查；Renderer 汇总本地阻塞项后回复 */
  onSwitchPrecheck(listener: (request: SwitchPrecheckRequest) => void): () => void
  replySwitchPrecheck(reply: SwitchPrecheckReply): Promise<boolean>
}
