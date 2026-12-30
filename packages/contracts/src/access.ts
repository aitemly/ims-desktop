import type { DataSource } from './data-source.ts'
import type { Goods, GoodsMutationResult, GoodsPage, GoodsUndoResult } from './goods.ts'
import type { ServiceCapabilities } from './capabilities.ts'

export interface DataAccessContext {
  readonly source: DataSource
  readonly generation: number
  readonly undoContextId: string
}

export interface GoodsDataAccess<Context extends DataAccessContext = DataAccessContext> {
  readonly capabilities?: Partial<ServiceCapabilities>
  list(context: Context): Promise<Goods[]>
  listPage(context: Context, query: unknown): Promise<GoodsPage>
  listCartonSizes(context: Context): Promise<string[]>
  create(context: Context, input: unknown): Promise<GoodsMutationResult>
  update(context: Context, id: unknown, input: unknown): Promise<GoodsMutationResult>
  updateStock(context: Context, id: unknown, stocks: unknown): Promise<GoodsMutationResult>
  remove(context: Context, id: unknown): Promise<void>
  removeMany(context: Context, ids: unknown): Promise<void>
  undo(context: Context): Promise<GoodsUndoResult>
}

/**
 * 业务通道只注册一次，并始终委托给注入的调度入口（生产环境为 DataSourceManager）。
 * 故意不接收上下文参数——数据源、世代和撤销上下文只能由主进程裁决。
 */
export interface GoodsDataDispatcher {
  list(): Promise<Goods[]>
  listPage(query: unknown): Promise<GoodsPage>
  listCartonSizes(): Promise<string[]>
  create(input: unknown): Promise<GoodsMutationResult>
  update(id: unknown, input: unknown): Promise<GoodsMutationResult>
  updateStock(id: unknown, stocks: unknown): Promise<GoodsMutationResult>
  remove(id: unknown): Promise<void>
  removeMany(ids: unknown): Promise<void>
  undo(): Promise<GoodsUndoResult>
}
