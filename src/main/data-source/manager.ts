import { randomUUID } from 'node:crypto'
import {
  LOCAL_SOURCE_CAPABILITIES,
  NO_SOURCE_CAPABILITIES,
  REMOTE_SOURCE_CAPABILITIES,
  type ServiceCapabilities
} from '@ims/contracts'
import {
  formatPrecheckBlockers,
  isDataSource,
  type DataSource,
  type DataSourcePhase,
  type DataSourceState,
  type SwitchPrecheckOutcome,
  type SwitchPrecheckRequest
} from '../../shared/data-source'
import { isOutcomeUnknownError, type GoodsInput } from '../../shared/goods'
import type { ImportResult } from '../../shared/goods-transfer'
import type { DataAccessContext, GoodsDataAccess, GoodsDataDispatcher, MaybePromise } from '../data-access/types'
import type { GoodsImportParseResult } from '../goods-import'
import { DEFAULT_PRECHECK_TIMEOUT_MS } from './precheck'
import { DataSourceError } from './errors'

/** 活动数据源的导入能力；未实现导入的数据源绝不回退到本地导入 */
export interface GoodsImportTransfer {
  previewImport(bytes: Uint8Array): Promise<GoodsImportParseResult>
  confirmImport(inputs: readonly GoodsInput[], baseline: string, previewHandle?: string): Promise<ImportResult>
}

function isThenable<T>(value: MaybePromise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function'
}

/**
 * 活动数据源的持久化适配器。`loadActive` 返回原始存储值：
 * 合法值一律保持（即使该后端未注册也不改写存储）；缺失/非法时采用 defaultSource 或本地可用默认，
 * 管理器启动过程绝不主动写回默认值。
 */
export interface DataSourcePersistence {
  loadActive(): MaybePromise<unknown>
  saveActive(source: DataSource): MaybePromise<void>
}

export interface DataSourceManagerOptions {
  local?: GoodsDataAccess
  /** 未提供时远端不可切换；生产环境在真实远端数据访问就绪前保持未提供 */
  remote?: GoodsDataAccess
  /** 可选后端集合（与 local/remote 字段等价，显式注入）；注册与应用启动可分开调用 registerBackend */
  backends?: Partial<Record<DataSource, GoodsDataAccess>>
  /** 未持久化选择时的初始策略；null 表示显式无选择启动，缺省在本地后端存在时默认本地 */
  defaultSource?: DataSource | null
  /** 按来源覆盖默认能力声明 */
  capabilities?: Partial<Record<DataSource, Partial<ServiceCapabilities>>>
  /** 导入预览/确认按活动源分发；未提供的目标源导入显式失败，不写本地 */
  transfer?: Partial<Record<DataSource, GoodsImportTransfer>>
  persistence: DataSourcePersistence
  /** 每个新工作区生成新的撤销上下文 ID */
  createUndoContextId?: () => string
  /** 等待在途写入的上限；超时取消本次切换而不取消写本身 */
  drainTimeoutMs?: number
  /** 多窗口切换预检查；未提供时不等待窗口回复（供纯后端单测或直接后端调用） */
  precheck?: (request: SwitchPrecheckRequest) => Promise<SwitchPrecheckOutcome>
  /** 预检查回调自身兜底超时（正常路径由预检查协调器按 precheckTimeoutMs 先超时清理） */
  precheckTimeoutMs?: number
  /** draining 后、持久化前的最终目标验证（如 local→remote 再查 /auth/session） */
  validateTarget?: (target: DataSource) => Promise<void>
  /** 外部协调器（如首次迁移）的切换阻塞原因；返回 null 表示允许切换 */
  switchBlocker?: () => string | null
}

type DataSourceListener = (state: DataSourceState) => void

/**
 * 数据源状态机与统一调度入口（不依赖 Electron，可在 Node 中直接测试）。
 *
 * 不变量：
 * - 业务请求只路由到当前活动后端，不接受调用方指定数据源，远端失败绝不回退本地。
 * - 切换期间拒绝新的业务操作和新的切换（`DATA_SOURCE_BUSY`）。
 * - 写入租约在第一个 await 之前同步登记；切换等待全部在途写入结束。
 * - 切换先持久化目标，再发布已提交状态；失败时活动源、世代和持久化值都保持原样。
 * - 切换前世代的读取结果以 `STALE_DATA_SOURCE` 拒绝，不作为当前结果返回。
 */
export class DataSourceManager implements GoodsDataDispatcher {
  private activeSource: DataSource | null = null
  private generation = 0
  private transitioning = false
  private phase: DataSourcePhase = 'idle'
  private undoContextId: string
  private readController = new AbortController()
  private unknownOutcomeCount = 0
  private readonly backends: Record<DataSource, GoodsDataAccess | undefined>
  private readonly transfers: Partial<Record<DataSource, GoodsImportTransfer>>
  private readonly capabilityOverrides: Record<DataSource, Partial<ServiceCapabilities>>
  private capabilityCache: Record<DataSource, ServiceCapabilities>
  private readonly inFlightWrites = new Set<Promise<unknown>>()
  private readonly listeners = new Set<DataSourceListener>()
  private readonly persistence: DataSourcePersistence
  private readonly createUndoContextId: () => string
  private readonly drainTimeoutMs: number
  private readonly precheck?: (request: SwitchPrecheckRequest) => Promise<SwitchPrecheckOutcome>
  private readonly precheckTimeoutMs: number
  private readonly validateTarget?: (target: DataSource) => Promise<void>
  private readonly switchBlocker?: () => string | null

  private constructor(options: DataSourceManagerOptions) {
    this.backends = { local: options.local ?? options.backends?.local, remote: options.remote ?? options.backends?.remote }
    this.transfers = { ...options.transfer }
    this.capabilityOverrides = { local: { ...options.capabilities?.local }, remote: { ...options.capabilities?.remote } }
    this.capabilityCache = { local: this.computeCapabilities('local'), remote: this.computeCapabilities('remote') }
    this.persistence = options.persistence
    this.createUndoContextId = options.createUndoContextId ?? randomUUID
    this.drainTimeoutMs = options.drainTimeoutMs ?? 30_000
    this.precheck = options.precheck
    this.precheckTimeoutMs = options.precheckTimeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS + 250
    this.validateTarget = options.validateTarget
    this.switchBlocker = options.switchBlocker
    this.undoContextId = this.createUndoContextId()
  }

  static async create(options: DataSourceManagerOptions): Promise<DataSourceManager> {
    const manager = new DataSourceManager(options)
    let persisted: unknown = null
    try {
      persisted = await options.persistence.loadActive()
    } catch (error) {
      console.warn('Failed to read the persisted data source; using configured default source:', error)
    }
    // 持久化为远端时始终保持远端，即使当前没有远端后端：业务请求会以
    // REMOTE_DATA_UNAVAILABLE 失败，由界面显示远端未连接并提供显式切回本地，
    // 绝不静默改用本地数据。存储值也不被改写。
    if (isDataSource(persisted)) {
      // 已有持久化选择一律保持原值，即使该后端当前未注册（由界面提示缺失并提供显式切换）
      manager.activeSource = persisted
    } else if ('defaultSource' in options) {
      manager.activeSource = options.defaultSource && isDataSource(options.defaultSource) ? options.defaultSource : null
    } else {
      manager.activeSource = manager.backends.local ? 'local' : null
    }
    return manager
  }

  getState(): DataSourceState {
    return {
      active: this.activeSource,
      generation: this.generation,
      transitioning: this.transitioning,
      phase: this.phase,
      availableSources: { local: this.backends.local !== undefined, remote: this.backends.remote !== undefined },
      capabilities: { ...this.currentCapabilities() },
      undoContextId: this.undoContextId,
      unknownOutcomeCount: this.unknownOutcomeCount
    }
  }

  /** 状态变化（含 transitioning 翻转）时收到完整快照；返回取消订阅函数 */
  subscribe(listener: DataSourceListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private computeCapabilities(source: DataSource): ServiceCapabilities {
    const base = source === 'local' ? LOCAL_SOURCE_CAPABILITIES : REMOTE_SOURCE_CAPABILITIES
    return { ...base, ...this.backends[source]?.capabilities, ...this.capabilityOverrides[source] }
  }

  private currentCapabilities(): ServiceCapabilities {
    if (this.activeSource === null || !this.backends[this.activeSource]) return { ...NO_SOURCE_CAPABILITIES }
    return this.capabilityCache[this.activeSource]
  }

  getCapabilities(source?: DataSource | null): ServiceCapabilities {
    const target = source === undefined ? this.activeSource : source
    if (target === null || !this.backends[target]) return { ...NO_SOURCE_CAPABILITIES }
    return { ...this.capabilityCache[target] }
  }

  /** 注册或替换某来源的后端实现；不改变当前 active 选择，也不写持久化 */
  registerBackend(source: DataSource, access: GoodsDataAccess | undefined, capabilities?: Partial<ServiceCapabilities>): void {
    if (this.transitioning) throw new DataSourceError('DATA_SOURCE_BUSY', '正在切换数据源，请稍后再变更后端注册')
    if (!isDataSource(source)) throw new DataSourceError('INVALID_DATA_SOURCE', '未知的数据源')
    this.backends[source] = access
    if (capabilities) this.capabilityOverrides[source] = { ...this.capabilityOverrides[source], ...capabilities }
    this.capabilityCache[source] = this.computeCapabilities(source)
    this.publish()
  }

  unregisterBackend(source: DataSource): void {
    this.registerBackend(source, undefined)
  }

  registerTransfer(source: DataSource, transfer: GoodsImportTransfer | undefined): void {
    if (this.transitioning) throw new DataSourceError('DATA_SOURCE_BUSY', '正在切换数据源，请稍后再变更导入注册')
    if (!isDataSource(source)) throw new DataSourceError('INVALID_DATA_SOURCE', '未知的数据源')
    if (transfer) this.transfers[source] = transfer
    else delete this.transfers[source]
    this.publish()
  }

  async switchSource(target: unknown): Promise<DataSourceState> {
    if (!isDataSource(target)) {
      throw new DataSourceError('INVALID_DATA_SOURCE', '未知的数据源')
    }
    if (this.transitioning) {
      throw new DataSourceError('DATA_SOURCE_BUSY', '正在切换数据源，请稍后重试')
    }
    // 同值切换是幂等操作：不写持久化、不增加世代、不广播。
    if (target === this.activeSource) return this.getState()
    const switchBlockReason = this.switchBlocker?.()
    if (switchBlockReason) {
      throw new DataSourceError('DATA_SOURCE_BUSY', switchBlockReason)
    }

    this.transitioning = true
    this.phase = 'checking'
    this.publish()
    try {
      // 1. 多窗口预检查：未保存表单、库存、导入导出或设置脏输入会阻止切换且不丢弃用户内容
      if (this.precheck) {
        const outcome = await this.runPrecheck({ switchRequestId: randomUUID(), target })
        if (!outcome.ok && outcome.reason === 'timeout') {
          throw new DataSourceError('DATA_SOURCE_PRECHECK_TIMEOUT', '窗口状态检查超时，已取消切换，请重试')
        }
        if (!outcome.ok) {
          throw new DataSourceError('DATA_SOURCE_BUSY', formatPrecheckBlockers(outcome.blockers))
        }
      }

      // 2. 进入 draining：主动取消旧世代读请求，等待在途写租约结束
      this.phase = 'draining'
      this.publish()
      this.readController.abort()
      this.readController = new AbortController()
      await this.drainWrites()

      // 3. 目标后端可用性与最终验证（例如切换前再次确认远端会话未在预检查期间失效）
      if (!this.backends[target]) {
        if (target === 'local') throw new DataSourceError('LOCAL_DATA_UNAVAILABLE', '本地数据暂不可用')
        throw new DataSourceError('REMOTE_DATA_UNAVAILABLE', '远端数据暂未开放')
      }
      if (this.validateTarget) await this.validateTarget(target)

      // 4. 持久化目标成功后再提交内存状态
      this.phase = 'committing'
      this.publish()
      try {
        // 先落盘再提交内存状态：持久化失败时活动源、世代和撤销上下文都不变。
        await this.persistence.saveActive(target)
      } catch (cause) {
        throw new DataSourceError('DATA_SOURCE_SWITCH_FAILED', '保存数据源设置失败', { cause })
      }
      this.activeSource = target
      this.generation += 1
      this.undoContextId = this.createUndoContextId()
    } finally {
      this.transitioning = false
      this.phase = 'idle'
      this.publish()
    }
    return this.getState()
  }

  /** 清除用户已核对的“写入结果未知”计数，不重发任何请求 */
  acknowledgeUnknownOutcomes(): DataSourceState {
    if (this.unknownOutcomeCount !== 0) {
      this.unknownOutcomeCount = 0
      this.publish()
    }
    return this.getState()
  }

  /** 远端会话失效（401）：保持 active 不变，取消远端在途读并推进世代使旧工作区状态作废 */
  handleRemoteSessionInvalidated(): void {
    if (this.activeSource !== 'remote') return
    this.readController.abort()
    this.readController = new AbortController()
    this.generation += 1
    this.undoContextId = this.createUndoContextId()
    this.publish()
  }

  // 业务操作：切换期间同步抛出 DATA_SOURCE_BUSY；同步后端的结果与抛错保持原样，不额外包 Promise。
  list() { return this.read((access, context) => access.list(context)) }
  listPage(query: unknown) { return this.read((access, context) => access.listPage(context, query)) }
  listCartonSizes() { return this.read((access, context) => access.listCartonSizes(context)) }
  create(input: unknown) { return this.write((access, context) => access.create(context, input)) }
  update(id: unknown, input: unknown) { return this.write((access, context) => access.update(context, id, input)) }
  updateStock(id: unknown, stocks: unknown) { return this.write((access, context) => access.updateStock(context, id, stocks)) }
  remove(id: unknown) { return this.write((access, context) => access.remove(context, id)) }
  removeMany(ids: unknown) { return this.write((access, context) => access.removeMany(context, ids)) }
  undo() {
    return this.write((access, context) => {
      if (!this.capabilityCache[context.source].undo) {
        throw new DataSourceError('UNDO_UNAVAILABLE', '当前数据源不支持撤销')
      }
      return access.undo(context)
    })
  }

  /** 当前活动源是否具备可用的导入能力；切换期间返回 false */
  supportsImport(): boolean {
    return !this.transitioning && this.activeSource !== null && this.capabilityCache[this.activeSource].importExcel && this.transfers[this.activeSource] !== undefined
  }

  private resolveImportTransfer(source: DataSource): GoodsImportTransfer {
    const transfer = this.transfers[source]
    if (!transfer || !this.capabilityCache[source].importExcel) {
      if (source === 'local') throw new DataSourceError('REMOTE_IMPORT_UNAVAILABLE', '本地 Excel 导入能力未启用，不会读取其他目录')
      throw new DataSourceError('REMOTE_IMPORT_UNAVAILABLE', '远端 Excel 导入尚未开放，不会写入本地目录')
    }
    return transfer
  }

  previewImport(bytes: Uint8Array) {
    return this.read((_access, context) => this.resolveImportTransfer(context.source).previewImport(bytes))
  }

  confirmImport(inputs: readonly GoodsInput[], baseline: string, previewHandle?: string) {
    return this.write((_access, context) => this.resolveImportTransfer(context.source).confirmImport(inputs, baseline, previewHandle))
  }

  /** 外部状态变化（如本地服务进程恢复）时向订阅窗口重新广播当前数据源快照（不改变 active 或 generation） */
  notifyStateChanged(): void {
    this.publish()
  }

  private read<T>(run: (access: GoodsDataAccess, context: DataAccessContext) => MaybePromise<T>): MaybePromise<T> {
    const { access, context } = this.capture()
    const result = run(access, context)
    // 同步结果在同一次调用内完成，世代不可能变化；只有异步结果才需要在返回后核对世代。
    return isThenable(result) ? this.settleRead(context, result) : result
  }

  private async settleRead<T>(context: DataAccessContext, pending: Promise<T>): Promise<T> {
    try {
      const result = await pending
      if (context.generation !== this.generation || context.signal?.aborted) {
        throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新加载')
      }
      return result
    } catch (error) {
      if (context.signal?.aborted || context.generation !== this.generation) {
        throw new DataSourceError('STALE_DATA_SOURCE', '数据源已切换，请重新加载', { cause: error })
      }
      throw error
    }
  }

  private write<T>(run: (access: GoodsDataAccess, context: DataAccessContext) => MaybePromise<T>): MaybePromise<T> {
    const { access, context } = this.capture()
    const result = run(access, context)
    // 同步写入已经在本次调用内结束，没有需要等待的租约。
    if (!isThenable(result)) return result
    // 写入租约必须同步登记，切换屏障才不会漏掉它；
    // 后端与上下文在登记前就已捕获，写入因此一定落在原数据源上。
    // 写入绝不主动 abort；仅把 OUTCOME_UNKNOWN 计入警告计数供界面提示核对。
    const tracked: Promise<T> = result
      .catch((error: unknown) => {
        if (isOutcomeUnknownError(error)) {
          this.unknownOutcomeCount += 1
          this.publish()
        }
        throw error
      })
      .finally(() => { this.inFlightWrites.delete(tracked) })
    this.inFlightWrites.add(tracked)
    return tracked
  }

  /** 同步捕获活动后端与上下文；切换期间直接拒绝 */
  private capture(): { access: GoodsDataAccess; context: DataAccessContext } {
    if (this.transitioning) {
      throw new DataSourceError('DATA_SOURCE_BUSY', '正在切换数据源，请稍后重试')
    }
    const source = this.activeSource
    if (source === null) {
      throw new DataSourceError('DATA_SOURCE_UNSELECTED', '尚未选择数据源，请先选择本地或远端数据源')
    }
    const access = this.backends[source]
    if (!access) {
      if (source === 'local') throw new DataSourceError('LOCAL_DATA_UNAVAILABLE', '本地数据暂不可用')
      throw new DataSourceError('REMOTE_DATA_UNAVAILABLE', '远端数据暂未开放')
    }
    return {
      access,
      context: { source, generation: this.generation, undoContextId: this.undoContextId, signal: this.readController.signal }
    }
  }

  private async runPrecheck(request: SwitchPrecheckRequest): Promise<SwitchPrecheckOutcome> {
    if (!this.precheck) return { ok: true }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const timeout = new Promise<SwitchPrecheckOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), this.precheckTimeoutMs)
        timer.unref?.()
      })
      return await Promise.race([this.precheck(request), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private drainWrites(): Promise<void> {
    // 切换期间新写入已被拒绝，调用时的快照包含所有仍在途的写。
    const pending = [...this.inFlightWrites]
    if (pending.length === 0) return Promise.resolve()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new DataSourceError('DATA_SOURCE_SWITCH_TIMEOUT', '在途操作尚未结束，已取消本次切换'))
      }, this.drainTimeoutMs)
      timer.unref?.()
      void Promise.allSettled(pending).then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private publish(): void {
    const state = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(state)
      } catch (error) {
        console.error('Data source listener failed:', error)
      }
    }
  }
}
