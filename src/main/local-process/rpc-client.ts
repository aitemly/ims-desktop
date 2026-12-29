import { randomUUID } from 'node:crypto'
import v8 from 'node:v8'
import { DataSourceError } from '../data-source/errors'
import {
  LOCAL_RPC_OPERATIONS,
  LOCAL_RPC_PROTOCOL_VERSION,
  RPC_CHUNK_BYTES,
  RPC_INLINE_MAX_BYTES,
  RpcPayloadAssembler,
  estimateStructuredBytes,
  isLocalRpcOperation,
  isValidRpcRequestId,
  type LocalRpcOperationName,
  type RpcErrorPayload
} from '@ims/local-service/rpc-protocol'

export interface LocalProcessTransport {
  readonly pid?: number
  postMessage(message: unknown): void
  kill(): void
  onMessage(listener: (message: unknown) => void): () => void
  onExit(listener: (code: number) => void): () => void
  onError?(listener: (error: Error) => void): () => void
}

export type LocalProcessTransportFactory = () => LocalProcessTransport

export type LocalServiceProcessState = 'not-started' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'crashed' | 'failed'
export type LocalServiceProcessReason =
  | 'never-started' | 'starting' | 'running' | 'explicit-stop' | 'start-failed'
  | 'crashed' | 'protocol-incompatible' | 'recovery-failed' | 'crash-loop'

export interface LocalServiceProcessStatus {
  readonly state: LocalServiceProcessState
  readonly reason: LocalServiceProcessReason
  readonly pid: number | null
  readonly instanceId: string | null
  readonly exitCode: number | null
  readonly lastError: string | null
  readonly pendingRequests: number
  readonly pendingWrites: number
  readonly unresolvedWrites: number
  readonly ignoredLateResponses: number
  readonly completedLateWrites: number
  readonly restartCount: number
  readonly businessDatabaseOpen: boolean
  readonly generation: number
}

export interface LocalServiceProcessClientOptions {
  readonly dataDir: string
  readonly transportFactory: LocalProcessTransportFactory
  readonly startTimeoutMs?: number
  readonly shutdownTimeoutMs?: number
  readonly shutdownKillWaitMs?: number
  readonly timeoutsMs?: Partial<Record<LocalRpcOperationName, number>>
  readonly enableTestHooks?: boolean
  readonly autoRestart?: boolean
  readonly maxAutoRestartsInWindow?: number
  readonly crashWindowMs?: number
  readonly onStatusChange?: (status: LocalServiceProcessStatus) => void
}

interface PendingEntry {
  readonly requestId: string
  readonly op: LocalRpcOperationName
  readonly kind: 'read' | 'write' | 'meta'
  readonly instanceId: string
  sentToChild: boolean
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: ReturnType<typeof setTimeout> | null
  signal?: AbortSignal
  onAbort?: () => void
}

export const LOCAL_PROCESS_OUTCOME_UNKNOWN_MESSAGE = '本地写入结果未确认（OUTCOME_UNKNOWN），请刷新列表核对业务状态，确认前请勿重复提交'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

function errorFromPayload(payload: RpcErrorPayload | undefined): DataSourceError {
  const code = payload?.code || 'LOCAL_OPERATION_FAILED'
  return new DataSourceError(code, payload?.message || '本地操作失败')
}

/**
 * 本地服务 Utility Process 宿主客户端与进程监督器（纯 Node 核心，只依赖传输接口）。
 * - 所有业务调用仅在握手 ready 后发送；消息带版本号 v、instanceId、requestId。
 * - 读支持超时/AbortSignal 按 requestId 取消并忽略迟到响应；写绝不主动取消或重放。
 * - 写超时/断连归类 OUTCOME_UNKNOWN 并继续跟踪未决写直至响应或确认进程终止，期间 switchBlocker 阻塞切换。
 * - 崩溃恢复只有在确认旧子进程退出后才拉起新子进程（防止两个实例并发写同一库），重启后核对业务库健康。
 */
export class LocalServiceProcessClient {
  private readonly dataDir: string
  private readonly transportFactory: LocalProcessTransportFactory
  private readonly startTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly shutdownKillWaitMs: number
  private readonly timeoutsMs: Partial<Record<LocalRpcOperationName, number>>
  private readonly enableTestHooks: boolean
  private readonly autoRestart: boolean
  private readonly maxAutoRestartsInWindow: number
  private readonly crashWindowMs: number
  private readonly listeners = new Set<(status: LocalServiceProcessStatus) => void>()
  private readonly externalOnStatus?: (status: LocalServiceProcessStatus) => void

  private state: LocalServiceProcessState = 'not-started'
  private reason: LocalServiceProcessReason = 'never-started'
  private instanceId: string | null = null
  private exitCode: number | null = null
  private lastError: string | null = null
  private generation = 0
  private restartCount = 0
  private ignoredLateResponses = 0
  private completedLateWrites = 0
  private businessDatabaseOpen = false
  private intentionalStopped = false
  private disposed = false

  private handle: LocalProcessTransport | null = null
  private currentExitPromise: Promise<number> | null = null
  private detachTransport: (() => void) | null = null
  private readonly intentionalKills = new WeakSet<LocalProcessTransport>()
  private helloResolvers: { resolve: (m: Record<string, unknown>) => void; reject: (e: unknown) => void } | null = null
  private initResolvers: { resolve: (m: Record<string, unknown>) => void; reject: (e: unknown) => void } | null = null
  private shutdownAckResolvers = new Map<string, (ok: boolean, error?: string) => void>()

  private readonly pending = new Map<string, PendingEntry>()
  private readonly unconfirmedWrites = new Set<string>()
  private readonly responseAssembler = new RpcPayloadAssembler(96 * 1024 * 1024, 8, 30_000)
  private crashTimestamps: number[] = []
  private lifecycleChain: Promise<unknown> = Promise.resolve()
  private readyPromise: Promise<void> | null = null
  private crashRestartScheduled = false

  constructor(options: LocalServiceProcessClientOptions) {
    this.dataDir = options.dataDir
    this.transportFactory = options.transportFactory
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 15_000
    this.shutdownKillWaitMs = options.shutdownKillWaitMs ?? 3_000
    this.timeoutsMs = { ...options.timeoutsMs }
    this.enableTestHooks = options.enableTestHooks ?? false
    this.autoRestart = options.autoRestart ?? true
    this.maxAutoRestartsInWindow = options.maxAutoRestartsInWindow ?? 3
    this.crashWindowMs = options.crashWindowMs ?? 20_000
    this.externalOnStatus = options.onStatusChange
  }

  private enqueueLifecycle<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(work, work)
    this.lifecycleChain = next.then(() => undefined, () => undefined)
    return next
  }

  onStatusChange(listener: (status: LocalServiceProcessStatus) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getStatus(): LocalServiceProcessStatus {
    let pendingWrites = 0
    for (const entry of this.pending.values()) if (entry.kind === 'write' && entry.sentToChild) pendingWrites += 1
    return {
      state: this.state,
      reason: this.reason,
      pid: this.handle?.pid ?? null,
      instanceId: this.instanceId,
      exitCode: this.exitCode,
      lastError: this.lastError,
      pendingRequests: this.pending.size,
      pendingWrites,
      unresolvedWrites: this.unconfirmedWrites.size,
      ignoredLateResponses: this.ignoredLateResponses,
      completedLateWrites: this.completedLateWrites,
      restartCount: this.restartCount,
      businessDatabaseOpen: this.businessDatabaseOpen,
      generation: this.generation
    }
  }

  hasUnresolvedWrites(): boolean {
    return this.unconfirmedWrites.size > 0
  }

  private notifyStatus(): void {
    const snapshot = this.getStatus()
    if (this.externalOnStatus) {
      try { this.externalOnStatus(snapshot) } catch { /* ignore */ }
    }
    for (const listener of this.listeners) {
      try { listener(snapshot) } catch { /* ignore */ }
    }
  }

  private markBusinessDbOpenFromPayload(op: LocalRpcOperationName, result: unknown): void {
    if (!result || typeof result !== 'object') return
    const rec = result as Record<string, unknown>
    if (op === 'control.health' || op === 'control.status' || op === 'control.closeDatabase') {
      if (typeof rec.businessDatabaseOpen === 'boolean') this.businessDatabaseOpen = rec.businessDatabaseOpen
    } else if (op.startsWith('goods.') || op === 'import.buildPreview' || op === 'import.confirm' || op === 'import.importBatch' || op.startsWith('migration.')) {
      this.businessDatabaseOpen = true
    }
  }

  async start(): Promise<void> {
    return this.enqueueLifecycle(() => this.startInternal({ verifyHealthAfter: false, resetCircuit: false }))
  }

  /** 显式重启/手动恢复：重置崩溃熔断计数，确认旧子进程终止后再启动新子进程并核对业务库健康 */
  async restart(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      this.crashTimestamps = []
      this.intentionalStopped = false
      await this.startInternal({ verifyHealthAfter: true, resetCircuit: true, forceNewChild: true })
    })
  }

  async recover(): Promise<void> {
    return this.restart()
  }

  private async startInternal(opts: { verifyHealthAfter: boolean; resetCircuit: boolean; forceNewChild?: boolean }): Promise<void> {
    if (this.disposed) throw new DataSourceError('LOCAL_SERVICE_STOPPED', '本地服务客户端已释放')
    if (this.state === 'ready' && this.handle && !opts.forceNewChild) return
    if (opts.resetCircuit) this.crashTimestamps = []
    this.intentionalStopped = false
    if (this.handle) {
      const stopped = await this.stopCurrentChild(true)
      if (!stopped.clean) throw new DataSourceError('LOCAL_SERVICE_SHUTDOWN_FAILED', '旧本地子进程未能干净停机，拒绝拉起第二个写入实例')
    }

    this.state = 'starting'
    this.reason = 'starting'
    this.lastError = null
    this.exitCode = null
    this.businessDatabaseOpen = false
    this.generation += 1
    this.notifyStatus()

    const sessionInstanceId = randomUUID()
    this.instanceId = sessionInstanceId
    let handle: LocalProcessTransport
    try {
      handle = this.transportFactory()
    } catch (error) {
      this.state = 'failed'
      this.reason = 'start-failed'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.notifyStatus()
      throw error
    }
    this.handle = handle

    let exitResolve!: (code: number) => void
    const exitPromise = new Promise<number>((resolve) => { exitResolve = resolve })
    let exitObserved = false

    const offMessage = handle.onMessage((msg) => {
      if (this.handle !== handle) return
      this.handleIncomingMessage(msg)
    })
    const offExit = handle.onExit((code) => {
      if (exitObserved) return
      exitObserved = true
      exitResolve(code)
      this.onChildExited(handle, code)
    })
    const offError = handle.onError ? handle.onError((error) => {
      this.lastError = error.message
      this.helloResolvers?.reject(error)
      this.initResolvers?.reject(error)
    }) : () => {}

    this.detachTransport = () => {
      try { offMessage() } catch { /* ignore */ }
      try { offExit() } catch { /* ignore */ }
      try { offError() } catch { /* ignore */ }
    }
    this.currentExitPromise = exitPromise

    const startupWork = (async () => {
      const hello = await Promise.race([
        new Promise<Record<string, unknown>>((resolve, reject) => {
          this.helloResolvers = { resolve, reject }
        }),
        delay(this.startTimeoutMs).then(() => { throw new DataSourceError('LOCAL_SERVICE_START_FAILED', `本地服务启动超时（${this.startTimeoutMs} ms 内未收到就绪握手）`) })
      ])
      this.helloResolvers = null

      if (hello.protocolVersion !== LOCAL_RPC_PROTOCOL_VERSION) {
        throw new DataSourceError('LOCAL_RPC_PROTOCOL_MISMATCH', `本地服务协议版本不兼容（子进程 ${String(hello.protocolVersion)}，期望 ${LOCAL_RPC_PROTOCOL_VERSION}）`)
      }

      const ack = await Promise.race([
        new Promise<Record<string, unknown>>((resolve, reject) => {
          this.initResolvers = { resolve, reject }
          handle.postMessage({
            type: 'init',
            v: LOCAL_RPC_PROTOCOL_VERSION,
            protocolVersion: LOCAL_RPC_PROTOCOL_VERSION,
            instanceId: sessionInstanceId,
            dataDir: this.dataDir,
            enableTestHooks: this.enableTestHooks
          })
        }),
        delay(this.startTimeoutMs).then(() => { throw new DataSourceError('LOCAL_SERVICE_START_FAILED', '本地服务初始化握手超时') })
      ])
      this.initResolvers = null
      if (ack.ok !== true) {
        const err = (ack.error ?? {}) as { code?: string; message?: string }
        throw new DataSourceError(err.code ?? 'LOCAL_SERVICE_START_FAILED', err.message ?? '本地服务初始化失败')
      }
    })()
    // 防止并发竞态退出时的未处理拒绝
    // 保留原始 startupWork 供 await（catch 已在下方 race 中消费）
    const trackedStartup = startupWork

    let readyResolve!: () => void
    let readyReject!: (e: unknown) => void
    const readyDeferredPromise = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
    readyDeferredPromise.catch(() => undefined)
    this.readyPromise = readyDeferredPromise

    const outcome = await Promise.race([
      trackedStartup.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error })),
      exitPromise.then((code) => ({ ok: false as const, error: new DataSourceError('LOCAL_SERVICE_START_FAILED', `本地服务启动阶段异常退出（退出码 ${code}）`) }))
    ])

    if (!outcome.ok) {
      const error = outcome.error
      this.helloResolvers = null
      this.initResolvers = null
      const code = (error as { code?: string })?.code
      this.reason = code === 'LOCAL_RPC_PROTOCOL_MISMATCH' ? 'protocol-incompatible' : 'start-failed'
      this.state = 'failed'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.intentionalKills.add(handle)
      try { handle.kill() } catch { /* ignore */ }
      await Promise.race([exitPromise, delay(1500)])
      if (this.handle === handle) {
        this.detachTransport?.()
        this.detachTransport = null
        this.handle = null
      }
      this.notifyStatus()
      readyReject(error)
      throw error
    }

    this.state = 'ready'
    this.reason = 'running'
    this.lastError = null
    this.notifyStatus()

    if (opts.verifyHealthAfter) {
      try {
        const health = await this.request('control.health', { verifyDatabase: true }) as { businessDatabaseOpen?: boolean }
        this.businessDatabaseOpen = health.businessDatabaseOpen === true
        this.notifyStatus()
      } catch (error) {
        this.state = 'failed'
        this.reason = 'recovery-failed'
        this.businessDatabaseOpen = false
        this.lastError = error instanceof Error ? error.message : String(error)
        this.notifyStatus()
        readyReject(error)
        throw error
      }
    }
    readyResolve()
  }

  private onChildExited(handle: LocalProcessTransport, code: number): void {
    if (this.handle !== handle) return

    if (this.intentionalKills.has(handle)) {
      // 由 startInternal 启动失败路径主动清理的旧句柄退出：只回收引用，不覆盖已分类的状态、不触发自动重启
      if (this.handle === handle) {
        this.detachTransport?.()
        this.detachTransport = null
        this.handle = null
      }
      return
    }

    const wasIntentional = this.intentionalStopped || this.state === 'stopping' || this.state === 'stopped'
    const wasStarting = this.state === 'starting'
    this.detachTransport?.()
    this.detachTransport = null
    this.handle = null
    this.exitCode = code
    this.businessDatabaseOpen = false
    this.helloResolvers?.reject(new DataSourceError('LOCAL_SERVICE_START_FAILED', `本地服务在握手前退出（退出码 ${code}）`))
    this.helloResolvers = null
    this.initResolvers?.reject(new DataSourceError('LOCAL_SERVICE_START_FAILED', `本地服务在初始化完成前退出（退出码 ${code}）`))
    this.initResolvers = null

    for (const [rid, entry] of [...this.pending.entries()]) {
      this.pending.delete(rid)
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.onAbort && entry.signal) entry.signal.removeEventListener('abort', entry.onAbort)
      if (entry.kind === 'write' && entry.sentToChild) {
        entry.reject(new DataSourceError('OUTCOME_UNKNOWN', LOCAL_PROCESS_OUTCOME_UNKNOWN_MESSAGE))
      } else {
        entry.reject(new DataSourceError('LOCAL_SERVICE_CRASHED', '本地服务进程已中断，未完成的读取已取消'))
      }
    }
    this.responseAssembler.clear()
    this.unconfirmedWrites.clear()
    for (const resolveAck of this.shutdownAckResolvers.values()) resolveAck(false, `子进程提前退出（退出码 ${code}）`)
    this.shutdownAckResolvers.clear()

    if (wasIntentional) {
      this.state = 'stopped'
      this.reason = 'explicit-stop'
      this.notifyStatus()
      return
    }

    if (wasStarting) {
      // 启动握手阶段退出交由 startInternal 的失败路径统一分类上报，不在此处并发触发自动重启覆盖失败状态
      this.state = 'failed'
      if (this.reason !== 'protocol-incompatible') this.reason = 'start-failed'
      this.lastError = this.lastError ?? `本地服务在启动握手阶段退出（退出码 ${code}）`
      this.notifyStatus()
      return
    }

    this.state = 'crashed'
    this.reason = 'crashed'
    this.lastError = `本地服务进程异常退出（退出码 ${code}）`
    this.notifyStatus()

    if (this.autoRestart && !this.disposed) this.scheduleCrashRecovery()
  }

  private scheduleCrashRecovery(): void {
    if (this.crashRestartScheduled) return
    const now = Date.now()
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < this.crashWindowMs)
    if (this.crashTimestamps.length >= this.maxAutoRestartsInWindow) {
      this.state = 'failed'
      this.reason = 'crash-loop'
      this.lastError = '本地服务在短时间内多次异常退出，已暂停自动重启；请确认业务数据后手动重试'
      this.notifyStatus()
      return
    }
    this.crashTimestamps.push(now)
    this.crashRestartScheduled = true
    void this.enqueueLifecycle(async () => {
      try {
        if (this.disposed || this.intentionalStopped || this.handle) return
        this.restartCount += 1
        await this.startInternal({ verifyHealthAfter: true, resetCircuit: false })
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        this.notifyStatus()
      } finally {
        this.crashRestartScheduled = false
      }
    })
  }

  private async stopCurrentChild(isGraceful: boolean): Promise<{ clean: boolean }> {
    const handle = this.handle
    if (!handle) {
      this.state = 'stopped'
      this.reason = 'explicit-stop'
      return { clean: true }
    }
    const sessionInstanceId = this.instanceId
    const exitPromise = this.currentExitPromise ?? Promise.resolve<number>(-1)

    this.state = 'stopping'
    this.reason = 'explicit-stop'
    this.notifyStatus()

    let ackOk = false
    let ackError: string | undefined
    if (isGraceful && sessionInstanceId) {
      const rid = randomUUID()
      const ackPromise = new Promise<boolean>((resolve) => {
        this.shutdownAckResolvers.set(rid, (ok, error) => {
          ackOk = ok
          ackError = error
          this.shutdownAckResolvers.delete(rid)
          resolve(ok)
        })
      })
      try {
        handle.postMessage({ type: 'shutdown', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId: sessionInstanceId, requestId: rid })
      } catch { ackOk = false }
      await Promise.race([ackPromise, delay(this.shutdownTimeoutMs)])
    }

    const exitResult = await Promise.race([
      exitPromise.then((code) => ({ exited: true as const, code })),
      delay(this.shutdownTimeoutMs).then(() => ({ exited: false as const, code: -1 }))
    ])
    let forced = !exitResult.exited
    let finalCode = exitResult.code
    if (!exitResult.exited) {
      this.intentionalKills.add(handle)
      try { handle.kill() } catch { /* ignore */ }
      const afterKill = await Promise.race([
        exitPromise.then((code) => ({ exited: true as const, code })),
        delay(this.shutdownKillWaitMs).then(() => ({ exited: false as const, code: -1 }))
      ])
      if (!afterKill.exited) {
        throw new DataSourceError('LOCAL_SERVICE_SHUTDOWN_FAILED', '本地子进程未能在限定时间内终止，已保留句柄；请重试关停')
      }
      finalCode = afterKill.code
    }

    this.detachTransport?.()
    this.detachTransport = null
    if (this.handle === handle) this.handle = null
    this.businessDatabaseOpen = false
    this.state = 'stopped'
    this.reason = 'explicit-stop'
    this.exitCode = finalCode
    this.notifyStatus()

    const clean = !forced && ackOk && finalCode === 0 && ackError === undefined
    return { clean }
  }

  /** 统一优雅停机入口：停止接单、排空写入、保存迁移进度、关闭数据库、等待子进程退出 */
  async stop(): Promise<void> {
    // 同步标记停止意图，保证 stop() 发出后新到的业务请求立即拒绝（不等生命周期微任务）
    this.intentionalStopped = true
    return this.enqueueLifecycle(async () => {
      this.intentionalStopped = true
      this.crashTimestamps = []
      if (!this.handle) {
        this.state = 'stopped'
        this.reason = 'explicit-stop'
        this.notifyStatus()
        return
      }
      const result = await this.stopCurrentChild(true)
      if (!result.clean) {
        throw new DataSourceError('LOCAL_SERVICE_SHUTDOWN_FAILED', '本地服务未完成优雅停机（已确认子进程终止并清理）；本次安装或重启操作已中止，可恢复后重试')
      }
    })
  }

  /** 排空写入并仅关闭子进程内业务库连接（不退出子进程） */
  async closeBusinessDatabase(): Promise<void> {
    if (this.state !== 'ready') return
    await this.request('control.closeDatabase', {})
  }

  async dispose(): Promise<void> {
    try { await this.stop() } catch { /* 尽力清理 */ }
    this.disposed = true
  }

  /** 测试/诊断强制结束当前子进程（模拟崩溃） */
  killChild(): void {
    this.handle?.kill()
  }

  private async awaitReadyForCall(): Promise<void> {
    if (this.intentionalStopped || this.disposed || this.state === 'stopping' || this.state === 'stopped') {
      throw new DataSourceError('LOCAL_SERVICE_STOPPED', '本地服务已停止，不再接收新业务请求')
    }
    if (this.state === 'ready') return

    if (this.state === 'starting') {
      const p = this.readyPromise
      if (p) {
        await Promise.race([
          p,
          delay(this.startTimeoutMs + 500).then(() => { throw new DataSourceError('LOCAL_SERVICE_START_FAILED', '本地服务尚未完成就绪握手') })
        ])
      }
      if ((this.state as LocalServiceProcessState) === 'ready') return
      throw new DataSourceError('LOCAL_SERVICE_UNAVAILABLE', '本地服务尚未就绪')
    }

    if (this.reason === 'protocol-incompatible' || this.reason === 'crash-loop') {
      throw new DataSourceError(
        this.reason === 'protocol-incompatible' ? 'LOCAL_RPC_PROTOCOL_MISMATCH' : 'LOCAL_SERVICE_CRASHED',
        this.lastError ?? (this.reason === 'crash-loop' ? '本地服务频繁崩溃，请手动重启本地服务或重启应用' : '本地服务协议版本不兼容')
      )
    }

    // not-started / failed / crashed：显式触发一次重启（通过 lifecycleChain 串行化）
    await this.restart()
    if ((this.state as LocalServiceProcessState) !== 'ready') throw new DataSourceError('LOCAL_SERVICE_UNAVAILABLE', '本地服务暂不可用')
  }

  /** 通用 RPC 请求：只接受白名单 op，跨进程只传可序列化 DTO */
  async request<T = unknown>(
    op: string,
    payload?: unknown,
    options?: { signal?: AbortSignal; context?: { generation?: number; undoContextId?: string }; timeoutMs?: number }
  ): Promise<T> {
    if (!isLocalRpcOperation(op)) throw new DataSourceError('LOCAL_RPC_UNKNOWN_OPERATION', `操作不在白名单中：${String(op)}`)
    const spec = LOCAL_RPC_OPERATIONS[op]
    if (options?.signal?.aborted) throw new DataSourceError('REQUEST_ABORTED', '读取已取消')

    await this.awaitReadyForCall()

    const handle = this.handle
    const instanceId = this.instanceId
    if (!handle || !instanceId || this.state !== 'ready') {
      throw new DataSourceError('LOCAL_SERVICE_UNAVAILABLE', '本地服务未处于就绪状态，请求未发送')
    }

    const requestId = randomUUID()
    const timeoutMs = options?.timeoutMs ?? this.timeoutsMs[op] ?? spec.timeoutMs

    return new Promise<T>((resolve, reject) => {
      const entry: PendingEntry = {
        requestId,
        op,
        kind: spec.kind,
        instanceId,
        sentToChild: false,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: null
      }

      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.onAbort && options?.signal) options.signal.removeEventListener('abort', entry.onAbort)
      }

      entry.timer = setTimeout(() => {
        if (this.pending.get(requestId) !== entry) return
        this.pending.delete(requestId)
        cleanup()
        if (spec.kind === 'read') {
          this.safePost({ type: 'cancel', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId, requestId })
          reject(new DataSourceError('LOCAL_RPC_TIMEOUT', '本地服务读取响应超时，已发送取消请求'))
        } else if (spec.kind === 'write') {
          this.unconfirmedWrites.add(requestId)
          this.notifyStatus()
          reject(new DataSourceError('OUTCOME_UNKNOWN', LOCAL_PROCESS_OUTCOME_UNKNOWN_MESSAGE))
        } else {
          reject(new DataSourceError('LOCAL_RPC_TIMEOUT', '本地服务控制请求超时'))
        }
      }, timeoutMs)
      entry.timer.unref?.()

      if (spec.kind === 'read' && options?.signal) {
        entry.signal = options.signal
        entry.onAbort = () => {
          if (this.pending.get(requestId) !== entry) return
          this.pending.delete(requestId)
          cleanup()
          this.safePost({ type: 'cancel', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId, requestId })
          reject(new DataSourceError('REQUEST_ABORTED', '读取已取消'))
        }
        options.signal.addEventListener('abort', entry.onAbort, { once: true })
      }

      this.pending.set(requestId, entry)

      try {
        const estimated = estimateStructuredBytes(payload)
        if (estimated <= RPC_INLINE_MAX_BYTES) {
          if (estimated > spec.maxRequestBytes) {
            throw new DataSourceError('LOCAL_RPC_PAYLOAD_TOO_LARGE', `请求载荷超过允许大小（${spec.maxRequestBytes} 字节）`)
          }
          handle.postMessage({
            type: 'request', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId, requestId,
            op, context: options?.context ?? {}, payload: payload ?? {}
          })
          entry.sentToChild = true
        } else {
          const serialized = v8.serialize({ op, context: options?.context ?? {}, payload: payload ?? {} })
          if (serialized.byteLength > spec.maxRequestBytes) {
            throw new DataSourceError('LOCAL_RPC_PAYLOAD_TOO_LARGE', `请求载荷超过允许大小（${serialized.byteLength} > ${spec.maxRequestBytes} 字节）`)
          }
          const totalBytes = serialized.byteLength
          const chunkCount = Math.max(1, Math.ceil(totalBytes / RPC_CHUNK_BYTES))
          handle.postMessage({ type: 'request-start', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId, requestId, op, totalBytes, chunkCount })
          for (let index = 0; index < chunkCount; index++) {
            const start = index * RPC_CHUNK_BYTES
            const end = Math.min(totalBytes, start + RPC_CHUNK_BYTES)
            const slice = new Uint8Array(serialized.buffer.slice(serialized.byteOffset + start, serialized.byteOffset + end))
            handle.postMessage({ type: 'request-chunk', v: LOCAL_RPC_PROTOCOL_VERSION, instanceId, requestId, index, data: slice })
          }
          entry.sentToChild = true
        }
      } catch (error) {
        if (this.pending.get(requestId) === entry) {
          this.pending.delete(requestId)
          cleanup()
          reject(error)
        }
      }
    })
  }

  private safePost(message: Record<string, unknown>): void {
    try { this.handle?.postMessage(message) } catch { /* 进程已退出 */ }
  }

  private handleIncomingMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const msg = raw as Record<string, unknown>

    if (msg.type === 'hello') {
      this.helloResolvers?.resolve(msg)
      return
    }
    if (msg.type === 'init-ack') {
      if (msg.ok === false) {
        const err = (msg.error ?? {}) as { code?: string; message?: string }
        this.initResolvers?.reject(new DataSourceError(err.code ?? 'LOCAL_SERVICE_START_FAILED', err.message ?? '本地服务初始化失败'))
        this.initResolvers = null
        return
      }
      if (msg.instanceId === this.instanceId) {
        this.initResolvers?.resolve(msg)
        this.initResolvers = null
      }
      return
    }

    if (!this.instanceId || msg.instanceId !== this.instanceId || msg.v !== LOCAL_RPC_PROTOCOL_VERSION) {
      if (msg.type === 'response' || msg.type === 'response-chunk' || msg.type === 'response-start') {
        this.ignoredLateResponses += 1
      }
      return
    }

    if (msg.type === 'shutdown-ack') {
      const rid = typeof msg.requestId === 'string' ? msg.requestId : ''
      const fn = this.shutdownAckResolvers.get(rid)
      if (fn) {
        this.shutdownAckResolvers.delete(rid)
        fn(msg.ok === true, typeof msg.error === 'string' ? msg.error : undefined)
      }
      return
    }

    if (msg.type === 'response-start') {
      const rid = msg.requestId
      if (!isValidRpcRequestId(rid) || !this.pending.has(rid)) {
        this.ignoredLateResponses += 1
        return
      }
      try {
        this.responseAssembler.start(rid, msg.totalBytes, msg.chunkCount)
      } catch { /* 畸形起始帧忽略 */ }
      return
    }

    if (msg.type === 'response-chunk') {
      const rid = msg.requestId
      if (!isValidRpcRequestId(rid) || !this.pending.has(rid)) {
        this.ignoredLateResponses += 1
        return
      }
      try {
        const done = this.responseAssembler.push(rid, msg.index, msg.data)
        if (done.complete) this.settlePending(rid, true, done.value, undefined)
      } catch (error) {
        this.responseAssembler.drop(rid)
        this.settlePending(rid, false, undefined, { code: 'LOCAL_RPC_CHUNK_INVALID', message: error instanceof Error ? error.message : '分块接收失败' })
      }
      return
    }

    if (msg.type === 'response') {
      const rid = msg.requestId
      if (!isValidRpcRequestId(rid)) return
      this.settlePending(rid, msg.ok === true, msg.result, (msg.error ?? undefined) as RpcErrorPayload | undefined)
    }
  }

  private settlePending(rid: string, ok: boolean, result: unknown, error?: RpcErrorPayload): void {
    const entry = this.pending.get(rid)
    if (!entry) {
      if (this.unconfirmedWrites.has(rid)) {
        this.unconfirmedWrites.delete(rid)
        this.completedLateWrites += 1
        this.notifyStatus()
      } else {
        this.ignoredLateResponses += 1
      }
      return
    }

    this.pending.delete(rid)
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.onAbort && entry.signal) entry.signal.removeEventListener('abort', entry.onAbort)

    if (ok) {
      this.markBusinessDbOpenFromPayload(entry.op, result)
      entry.resolve(result)
    } else {
      entry.reject(errorFromPayload(error))
    }
  }
}
