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
  changed: 'dataSource:changed'
} as const

/** 切换与调度失败使用的类型化错误码；业务校验错误仍沿用既有返回形状 */
export type DataSourceErrorCode =
  | 'INVALID_DATA_SOURCE' // 目标不是已知的数据源
  | 'DATA_SOURCE_BUSY' // 正在切换，拒绝新的业务操作或新的切换
  | 'REMOTE_DATA_UNAVAILABLE' // 目标数据源没有可用的数据访问实现
  | 'STALE_DATA_SOURCE' // 结果来自切换前的世代
  | 'DATA_SOURCE_SWITCH_FAILED' // 切换结果未能持久化，保持原状态
  | 'DATA_SOURCE_SWITCH_TIMEOUT' // 在途写入在限定时间内未结束，放弃本次切换但保留原源写入
  | 'REMOTE_IMPORT_UNAVAILABLE' // 当前数据源暂不支持远端 Excel 导入确认，拒绝而非写入本地

export function isDataSource(value: unknown): value is DataSource {
  return value === 'local' || value === 'remote'
}

export interface DataSourceState {
  readonly active: DataSource
  /** 每次成功切换 +1；旧世代的读取结果据此作废 */
  readonly generation: number
  readonly transitioning: boolean
  readonly availableSources: { readonly local: boolean; readonly remote: boolean }
  /** 每个工作区（世代）唯一；远端撤销上下文以此隔离 */
  readonly undoContextId: string
}

export interface DataSourceSwitchInput {
  readonly target: DataSource
}

export interface DataSourceBridge {
  getState(): Promise<DataSourceState>
  /** 切换失败时抛出带 `code` 的错误，当前数据源保持不变 */
  switch(input: DataSourceSwitchInput): Promise<DataSourceState>
  onChanged(listener: (state: DataSourceState) => void): () => void
}
