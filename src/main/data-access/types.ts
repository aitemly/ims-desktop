import type { DataSource } from '../../shared/data-source'
import type { Goods, GoodsMutationResult, GoodsPage, GoodsUndoResult } from '../../shared/goods'
import type { ServiceCapabilities } from '@ims/contracts'

/**
 * 数据访问上下文：由主进程在请求开始时捕获，Renderer 不能传入。
 * 本地实现目前只记录来源；远端实现将依赖 source、generation 和 undoContextId。
 */
export type MaybePromise<T> = T | Promise<T>

export interface DataAccessContext {
  readonly source: DataSource
  readonly generation: number
  readonly undoContextId: string
  /** 切换进入 draining 时取消旧世代读请求的 AbortSignal；写请求不得使用它中止已发出的 HTTP 写 */
  readonly signal?: AbortSignal
}

/**
 * 货品数据访问：本地与（未来的）远端实现同一签名。
 *
 * 入参保持 IPC 原始值（`unknown`），由具体实现校验，
 * 因此既有的业务错误返回形状（`GoodsMutationResult`、`GoodsUndoResult`）和抛错行为在切换层保持不变。
 * 返回值允许同步：本地 SQLite 读取与校验错误原本就是同步的，切换层不额外包一层 Promise。
 */
export interface GoodsDataAccess {
  /** 可选的能力声明覆盖；未声明时使用来源类型的默认能力 */
  readonly capabilities?: Partial<ServiceCapabilities>
  list(context: DataAccessContext): MaybePromise<Goods[]>
  listPage(context: DataAccessContext, query: unknown): MaybePromise<GoodsPage>
  listCartonSizes(context: DataAccessContext): MaybePromise<string[]>
  create(context: DataAccessContext, input: unknown): MaybePromise<GoodsMutationResult>
  update(context: DataAccessContext, id: unknown, input: unknown): MaybePromise<GoodsMutationResult>
  updateStock(context: DataAccessContext, id: unknown, stocks: unknown): MaybePromise<GoodsMutationResult>
  remove(context: DataAccessContext, id: unknown): MaybePromise<void>
  removeMany(context: DataAccessContext, ids: unknown): MaybePromise<void>
  undo(context: DataAccessContext): MaybePromise<GoodsUndoResult>
}

/**
 * 业务通道的稳定调度入口：通道只注册一次，并始终委托给同一个实现。
 * 故意不接收上下文参数——数据源、世代和撤销上下文只能由主进程裁决。
 */
export interface GoodsDataDispatcher {
  list(): MaybePromise<Goods[]>
  listPage(query: unknown): MaybePromise<GoodsPage>
  listCartonSizes(): MaybePromise<string[]>
  create(input: unknown): MaybePromise<GoodsMutationResult>
  update(id: unknown, input: unknown): MaybePromise<GoodsMutationResult>
  updateStock(id: unknown, stocks: unknown): MaybePromise<GoodsMutationResult>
  remove(id: unknown): MaybePromise<void>
  removeMany(ids: unknown): MaybePromise<void>
  undo(): MaybePromise<GoodsUndoResult>
}
