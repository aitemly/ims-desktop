import type { DataSource } from '../../shared/data-source'
import {
  MIGRATION_SOURCE_SCHEMA_VERSION,
  type MigrationPrecheckInfo,
  type MigrationResult,
  type MigrationResultSummary,
  type MigrationState
} from '../../shared/migration'
import type { RemoteRequestOptions, RemoteResponse } from '../remote/client'
import type { LocalMigrationStagingPort, SnapshotManifest } from '@ims/local-service'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_UPLOAD_ATTEMPTS = 3

export interface MigrationHttpClient {
  request<T>(options: RemoteRequestOptions): Promise<RemoteResponse<T>>
}

/**
 * 迁移协调器只依赖受限本地迁移数据端口与远端请求器获取器：
 * 不接收同步逐项回调、数据库句柄、窗口或任意文件路径，也不直接读写本地文件或执行 SQL。
 */
export interface MigrationServiceDependencies {
  /** 本地快照与暂存能力；纯远端或未启用本地包时缺省（缺省时绝不触碰本地暂存或指针） */
  readonly local?: LocalMigrationStagingPort
  readonly getActiveSource: () => DataSource | null
  readonly getRemoteClient: () => Promise<MigrationHttpClient | null>
  /** 当前远端目标标识（如 serviceUrl），用于恢复时校验未完成任务所属目标 */
  readonly getTargetKey?: () => string | null
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

interface LocalMigrationPointer {
  readonly version: 1
  readonly snapshotId: string
  readonly sourceInstanceId: string
  batchId: string | null
  targetKey?: string
}

interface RemoteMigrationBatch {
  readonly id: string
  readonly status: string
  readonly sourceInstanceId: string
  readonly expectedGoodsCount: number
  readonly expectedColorCount: number
  readonly expectedImageCount: number
  readonly uploadedChunkCount: number
  readonly uploadedImageCount: number
  readonly result: unknown
}

interface RemotePrecheckData {
  readonly targetEmpty: boolean
  readonly goodsCount: number
  readonly colorCount: number
  readonly activeBatchId: string | null
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function'
}

class MigrationStepError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

function fail<T>(code: string, message: string): MigrationResult<T> {
  return { ok: false, code, message }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof MigrationStepError) return error.code
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'MIGRATION_FAILED'
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 300)
  return '迁移失败，请重试'
}

function isTransportFailure(code: string): boolean {
  return code === 'OUTCOME_UNKNOWN' || code === 'CONNECTION_FAILED' || code === 'TIMEOUT'
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function parseRemoteBatch(value: unknown): RemoteMigrationBatch | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const numbers = [
    record.expectedGoodsCount,
    record.expectedColorCount,
    record.expectedImageCount,
    record.uploadedChunkCount,
    record.uploadedImageCount
  ].map(nonNegativeInt)
  if (
    typeof record.id !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.sourceInstanceId !== 'string' ||
    numbers.some((entry) => entry === null)
  ) {
    return null
  }
  return {
    id: record.id,
    status: record.status,
    sourceInstanceId: record.sourceInstanceId,
    expectedGoodsCount: numbers[0]!,
    expectedColorCount: numbers[1]!,
    expectedImageCount: numbers[2]!,
    uploadedChunkCount: numbers[3]!,
    uploadedImageCount: numbers[4]!,
    result: record.result ?? null
  }
}

function parseRemotePrecheck(value: unknown): RemotePrecheckData | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const goodsCount = nonNegativeInt(record.goodsCount)
  const colorCount = nonNegativeInt(record.colorCount)
  if (typeof record.targetEmpty !== 'boolean' || goodsCount === null || colorCount === null) return null
  const activeBatchId =
    typeof record.activeBatchId === 'string' && UUID_PATTERN.test(record.activeBatchId) ? record.activeBatchId : null
  return { targetEmpty: record.targetEmpty, goodsCount, colorCount, activeBatchId }
}

/**
 * 首次本地→远端迁移编排（纯主进程模块，不依赖 Electron；快照落盘后上传只读暂存副本）。
 *
 * - 远端失败绝不回退本地，也绝不修改本地 SQLite 或本地图片文件；
 * - 分片/图片 PUT 幂等：同编号同摘要或同 UUID 同摘要只重传相同字节，有限次数自动重试；
 * - `POST /migrations` 与 `POST .../commit` 结果未知时不盲目重发，先查询远端真实批次状态；
 * - 未完成批次持久化非敏感指针，重启后可由用户主动恢复；本地暂存丢失时不假装续传。
 */
export class MigrationService {
  private readonly deps: MigrationServiceDependencies
  private readonly onState: ((state: MigrationState) => void) | undefined
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private pointer: LocalMigrationPointer | null
  private running = false
  private state: MigrationState
  private pointerLoaded = false
  private readonly initialStateReady: Promise<void>

  constructor(
    deps: MigrationServiceDependencies,
    onState?: (state: MigrationState) => void
  ) {
    this.deps = deps
    this.onState = onState
    this.sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)))
    this.now = deps.now ?? Date.now
    this.pointer = null
    this.state = {
      phase: 'idle',
      batchId: null,
      expectedGoodsCount: 0,
      expectedColorCount: 0,
      expectedImageCount: 0,
      totalChunks: 0,
      uploadedChunks: 0,
      uploadedImages: 0,
      percent: 0,
      errorCode: null,
      errorMessage: null,
      canResume: false,
      switchBlocked: false,
      running: false,
      result: null,
      updatedAt: new Date(this.now()).toISOString()
    }
    if (this.deps.local) {
      const synced = this.initSyncLocalState()
      if (synced) {
        this.pointerLoaded = true
        this.initialStateReady = Promise.resolve()
      } else {
        this.initialStateReady = this.loadInitialLocalStateAsync().catch(() => {
          this.pointerLoaded = true
        })
      }
    } else {
      this.pointerLoaded = true
      this.initialStateReady = Promise.resolve()
    }
  }

  getState(): MigrationState {
    return { ...this.state }
  }

  /** 供 DataSourceManager.switchBlocker 同步调用：未结束批次或迁移运行期间禁止切换 */
  switchBlockReason(): string | null {
    if (!this.deps.local) return null
    if (!this.pointerLoaded) return null
    if (this.running || (this.pointer !== null && this.pointer.batchId !== null && this.state.phase !== 'completed' && this.state.phase !== 'cancelled')) {
      return '首次迁移尚未完成或正在执行，请先完成或取消迁移后再切换数据源'
    }
    return null
  }

  async precheck(): Promise<MigrationResult<MigrationPrecheckInfo>> {
    if (!this.deps.local) {
      return fail('LOCAL_DATA_UNAVAILABLE', '当前运行模式未启用本地快照来源，无法执行本地到远端迁移；本地未完成任务保持不变')
    }
    await this.initialStateReady
    if (this.deps.getActiveSource() !== 'local') {
      return fail('MIGRATION_SOURCE_NOT_LOCAL', '当前活动数据源不是本地，请先切换到本地数据后再进行首次迁移')
    }
    const client = await this.deps.getRemoteClient()
    if (!client) return fail('UNAUTHENTICATED', '远端尚未登录，请先登录远端服务后再检查迁移目标')

    try {
      const response = await client.request<unknown>({
        method: 'POST',
        path: '/api/v1/migrations/precheck',
        body: { sourceSchemaVersion: MIGRATION_SOURCE_SCHEMA_VERSION },
        timeoutMs: 15_000
      })
      if (!response.ok) return fail(response.error.code, response.error.message)
      const remote = parseRemotePrecheck(response.value)
      if (!remote) return fail('INVALID_SERVER_RESPONSE', '远端迁移预检查响应格式不正确')

      const stats = await this.deps.local.getMigrationStats()
      const localBatchId = this.pointer?.batchId ?? null
      const manifest = this.pointer ? await this.loadManifest(this.pointer) : null
      const localReady = Boolean(
        this.pointer &&
        manifest &&
        await this.localFilesPresent(this.pointer, manifest)
      )
      const resumable = Boolean(localBatchId && localBatchId === remote.activeBatchId && localReady)

      let message: string | null = null
      if (localBatchId && remote.activeBatchId && localBatchId === remote.activeBatchId) {
        message = localReady ? '检测到上次未完成的迁移，可继续断点上传。' : '检测到未完成的迁移批次，但本地暂存快照不完整，请取消后重新开始。'
      } else if (remote.activeBatchId && remote.activeBatchId !== localBatchId) {
        message = '远端存在未完成的迁移批次（非当前本机暂存记录），请明确取消该远端批次后再开始。'
      } else if (!remote.targetEmpty) {
        message = '远端目标已有业务数据，不能执行首次迁移；不会覆盖或合并远端数据。'
      }

      return {
        ok: true,
        value: {
          localGoodsCount: stats.goodsCount,
          localColorCount: stats.colorCount,
          localImageCount: stats.imageCount,
          targetEmpty: remote.targetEmpty,
          targetGoodsCount: remote.goodsCount,
          targetColorCount: remote.colorCount,
          activeBatchId: remote.activeBatchId,
          localBatchId,
          resumable,
          message
        }
      }
    } catch (error) {
      return fail(errorCodeOf(error), errorMessageOf(error))
    }
  }

  async start(): Promise<MigrationResult<MigrationState>> {
    if (!this.deps.local) {
      return fail('LOCAL_DATA_UNAVAILABLE', '当前运行模式未启用本地快照来源，无法开始本地到远端迁移')
    }
    await this.initialStateReady
    if (this.running) return fail('DATA_SOURCE_BUSY', '迁移已在进行中，请勿重复启动')
    if (this.deps.getActiveSource() !== 'local') {
      return fail('MIGRATION_SOURCE_NOT_LOCAL', '请先切换到本地数据后再执行首次迁移')
    }
    const client = await this.deps.getRemoteClient()
    if (!client) return fail('UNAUTHENTICATED', '远端尚未登录，请重新登录后再开始迁移')

    this.running = true
    this.publish({ errorCode: null, errorMessage: null })
    try {
      return await this.runMigration(client)
    } catch (error) {
      const code = errorCodeOf(error)
      const message = errorMessageOf(error)
      const recoverable = this.pointer !== null && this.pointer.batchId !== null
      const usable = recoverable && (await this.hasUsableStaging())
      this.publish({
        phase: 'failed',
        errorCode: code,
        errorMessage: message,
        canResume: usable,
        switchBlocked: this.computeSwitchBlocked()
      })
      return fail(code, message)
    } finally {
      this.running = false
      this.publish({ switchBlocked: this.computeSwitchBlocked() })
    }
  }

  async cancel(): Promise<MigrationResult<MigrationState>> {
    if (!this.deps.local) return fail('LOCAL_DATA_UNAVAILABLE', '当前未启用本地快照来源，不会清理任何本地批次或暂存')
    await this.initialStateReady
    if (this.running) return fail('DATA_SOURCE_BUSY', '迁移正在执行当前步骤，请等待步骤结束后再取消')
    const batchId = this.pointer?.batchId ?? null
    if (batchId) {
      const client = await this.deps.getRemoteClient()
      if (!client) return fail('UNAUTHENTICATED', '远端未登录，暂时无法取消远端批次；请重新登录后重试')
      let response: RemoteResponse<unknown>
      try {
        response = await client.request<unknown>({
          method: 'DELETE',
          path: `/api/v1/migrations/${batchId}`,
          timeoutMs: 30_000
        })
      } catch (error) {
        return fail('CANCEL_UNCONFIRMED', `取消请求结果未确认，请检查网络后重试取消：${errorMessageOf(error)}`)
      }
      if (!response.ok && response.status !== 404) {
        if (response.error.code === 'MIGRATION_STATE_CONFLICT') {
          const remote = await this.fetchBatchSafely(client, batchId)
          if (remote?.status === 'completed') {
            await this.completeLocally(remote.result)
            return { ok: true, value: this.getState() }
          }
        }
        return fail(response.error.code, response.error.message)
      }
    }
    await this.clearLocalMigration()
    this.publish({
      phase: 'cancelled',
      batchId: null,
      expectedGoodsCount: 0,
      expectedColorCount: 0,
      expectedImageCount: 0,
      totalChunks: 0,
      uploadedChunks: 0,
      uploadedImages: 0,
      percent: 0,
      errorCode: null,
      errorMessage: null,
      canResume: false,
      result: null,
      switchBlocked: false
    })
    return { ok: true, value: this.getState() }
  }

  /** 显式取消远端残留的未结束批次（用户在面板点击确认后调用，绝不自动调用） */
  async abandonBatch(batchId: string): Promise<MigrationResult<MigrationState>> {
    if (!this.deps.local) return fail('LOCAL_DATA_UNAVAILABLE', '当前未启用本地快照来源，不执行本地关联迁移操作')
    await this.initialStateReady
    if (!UUID_PATTERN.test(batchId)) return fail('INVALID_INPUT', '批次 ID 格式不正确')
    const client = await this.deps.getRemoteClient()
    if (!client) return fail('UNAUTHENTICATED', '远端未登录，请先登录后再取消该批次')
    try {
      const response = await client.request<unknown>({
        method: 'DELETE',
        path: `/api/v1/migrations/${batchId}`,
        timeoutMs: 30_000
      })
      if (!response.ok && response.status !== 404) {
        if (response.error.code === 'MIGRATION_STATE_CONFLICT') {
          return fail(response.error.code, '该批次已提交或正在提交，不能按未结束批次取消；请先查询状态。')
        }
        return fail(response.error.code, response.error.message)
      }
      if (this.pointer?.batchId === batchId) {
        await this.clearLocalMigration()
        this.publish({ phase: 'idle', batchId: null, canResume: false, switchBlocked: false, errorCode: null, errorMessage: null })
      }
      return { ok: true, value: this.getState() }
    } catch (error) {
      return fail(errorCodeOf(error), `取消结果未确认，请重试：${errorMessageOf(error)}`)
    }
  }

  async reconcile(): Promise<MigrationResult<MigrationState>> {
    if (!this.deps.local) return fail('LOCAL_DATA_UNAVAILABLE', '当前未启用本地快照来源，不处理本地迁移批次')
    await this.initialStateReady
    const client = await this.deps.getRemoteClient()
    if (!client) return fail('UNAUTHENTICATED', '远端未登录，请重新登录后查询批次状态')

    let targetId = this.pointer?.batchId ?? null
    if (!targetId) {
      try {
        targetId = (await this.remotePrecheck(client)).activeBatchId
      } catch {
        return fail('CONNECTION_FAILED', '暂时无法连接远端查询批次状态，请稍后重试')
      }
    }
    if (!targetId) {
      this.publish({ phase: 'idle', errorCode: null, errorMessage: null })
      return { ok: true, value: this.getState() }
    }

    let remote: RemoteMigrationBatch | null = null
    try {
      remote = await this.fetchBatchSafely(client, targetId)
    } catch {
      return fail('CONNECTION_FAILED', '无法查询远端迁移批次，请检查网络后重试')
    }
    if (!remote) {
      await this.clearLocalMigration()
      this.publish({ phase: 'idle', batchId: null, canResume: false, switchBlocked: false })
      return { ok: true, value: this.getState() }
    }

    if (remote.status === 'completed') {
      try {
        await this.completeLocally(remote.result)
        return { ok: true, value: this.getState() }
      } catch (error) {
        this.publish({ phase: 'failed', errorCode: 'MIGRATION_VERIFY_FAILED', errorMessage: errorMessageOf(error), batchId: remote.id })
        return fail('MIGRATION_VERIFY_FAILED', errorMessageOf(error))
      }
    }
    if (remote.status === 'cancelled' || remote.status === 'failed') {
      await this.clearLocalMigration()
      this.publish({ phase: 'cancelled', batchId: null, canResume: false, switchBlocked: false })
      return { ok: true, value: this.getState() }
    }

    if (this.pointer) {
      if (this.pointer.batchId === null) {
        this.pointer = { ...this.pointer, batchId: remote.id }
        await this.savePointer(this.pointer)
      }
      const usable = await this.hasUsableStaging()
      this.publish({
        phase: 'idle',
        batchId: remote.id,
        uploadedChunks: remote.uploadedChunkCount,
        uploadedImages: remote.uploadedImageCount,
        errorCode: null,
        errorMessage: null,
        canResume: usable,
        switchBlocked: this.computeSwitchBlocked()
      })
      return { ok: true, value: this.getState() }
    }
    return { ok: true, value: this.getState() }
  }

  private async runMigration(client: MigrationHttpClient): Promise<MigrationResult<MigrationState>> {
    let pointer = this.pointer
    if (pointer?.batchId) {
      const remote = await this.fetchBatchSafely(client, pointer.batchId)
      if (remote === null) {
        // 远端已无该批次：清理失效本地指针后按全新快照流程重新检查
        await this.clearLocalMigration()
        pointer = null
      } else if (remote.status === 'completed') {
        await this.completeLocally(remote.result)
        return { ok: true, value: this.getState() }
      } else if (remote.status === 'uploading' || remote.status === 'ready') {
        const manifest = await this.loadManifest(pointer)
        if (!manifest || !(await this.localFilesPresent(pointer, manifest))) {
          return await this.handleLostLocalStaging(client, pointer.batchId)
        }
        // 恢复前校验原任务来源实例与目标远端一致，不一致时保留本地暂存与指针、绝不向错误目标上传
        const currentSourceId = await this.deps.local!.getSourceInstanceId()
        const currentTargetKey = this.deps.getTargetKey?.() ?? undefined
        const targetMismatch = pointer.targetKey !== undefined && currentTargetKey !== pointer.targetKey
        const sourceMismatch = manifest.sourceInstanceId !== currentSourceId
        if (targetMismatch || sourceMismatch) {
          const code = targetMismatch ? 'MIGRATION_TARGET_MISMATCH' : 'MIGRATION_SOURCE_MISMATCH'
          this.publish({
            phase: 'failed',
            errorCode: code,
            errorMessage: targetMismatch
              ? '未完成任务的目标远端与当前连接地址不一致，已保留本地暂存与指针；请切回原目标服务处理后再继续。'
              : '未完成任务记录的本地来源实例与当前本地库不一致，已保留现场，请核对数据来源后再处理。'
          })
          return fail(code, targetMismatch
            ? '未完成任务的目标远端与当前连接不一致'
            : '未完成任务的本地来源实例与当前库不一致')
        }
        if (
          manifest.sourceInstanceId !== remote.sourceInstanceId ||
          manifest.goodsCount !== remote.expectedGoodsCount ||
          manifest.colorCount !== remote.expectedColorCount ||
          manifest.imageCount !== remote.expectedImageCount
        ) {
          this.publish({
            phase: 'failed',
            errorCode: 'MIGRATION_STATE_CONFLICT',
            errorMessage: '本地暂存快照与远端批次的期望清单不一致，请取消该批次后重新开始。'
          })
          return fail('MIGRATION_STATE_CONFLICT', '本地暂存快照与远端批次清单不一致')
        }
        const startChunk = Math.min(Math.max(0, remote.uploadedChunkCount), manifest.chunks.length)
        return await this.uploadAndCommit(client, manifest, startChunk, remote.uploadedImageCount)
      } else {
        await this.clearLocalMigration()
        pointer = null
      }
    }

    this.publish({ phase: 'precheck' })
    const precheck = await this.remotePrecheck(client)
    if (!precheck.targetEmpty) {
      this.publish({
        phase: 'failed',
        errorCode: 'MIGRATION_TARGET_NOT_EMPTY',
        errorMessage: '远端目标已有业务数据，不能执行首次迁移；不会覆盖或合并远端数据。'
      })
      return fail('MIGRATION_TARGET_NOT_EMPTY', '远端目标非空，已拒绝首次迁移')
    }
    if (precheck.activeBatchId) {
      this.publish({
        phase: 'failed',
        errorCode: 'MIGRATION_ALREADY_ACTIVE',
        errorMessage: '远端已存在一个未结束的迁移批次，请先在面板中取消该批次后再开始。'
      })
      return fail('MIGRATION_ALREADY_ACTIVE', '远端已有未结束的迁移批次')
    }

    await this.clearLocalMigration()
    const localPort = this.deps.local!
    const sourceInstanceId = await localPort.getSourceInstanceId()
    this.publish({ phase: 'snapshot' })

    let manifest: SnapshotManifest
    try {
      // 一次异步在本地服务受控写入边界内完成一致数据捕获与图片暂存，只返回快照标识与清单
      const captured = await localPort.captureMigrationSnapshot(sourceInstanceId)
      manifest = captured.manifest
    } catch (error) {
      const message = errorMessageOf(error)
      this.publish({ phase: 'failed', errorCode: 'MIGRATION_SNAPSHOT_FAILED', errorMessage: message })
      return fail('MIGRATION_SNAPSHOT_FAILED', message)
    }

    const targetKey = this.deps.getTargetKey?.() ?? undefined
    pointer = {
      version: 1, snapshotId: manifest.snapshotId, sourceInstanceId: manifest.sourceInstanceId, batchId: null,
      ...(targetKey ? { targetKey } : {})
    }
    this.pointer = pointer
    await this.savePointer(pointer)
    this.publish({
      expectedGoodsCount: manifest.goodsCount,
      expectedColorCount: manifest.colorCount,
      expectedImageCount: manifest.imageCount,
      totalChunks: manifest.chunks.length,
      uploadedChunks: 0,
      uploadedImages: 0
    })

    const createBody = {
      sourceInstanceId: manifest.sourceInstanceId,
      sourceSchemaVersion: MIGRATION_SOURCE_SCHEMA_VERSION,
      manifestSha256: manifest.manifestSha256,
      goodsCount: manifest.goodsCount,
      colorCount: manifest.colorCount,
      imageCount: manifest.imageCount
    }
    let createdId: string | null = null
    try {
      const response = await client.request<unknown>({
        method: 'POST',
        path: '/api/v1/migrations',
        body: createBody,
        timeoutMs: 60_000
      })
      if (response.ok) {
        const value = response.value as { id?: unknown } | null
        if (typeof value?.id === 'string' && UUID_PATTERN.test(value.id)) createdId = value.id
      } else {
        await this.clearLocalMigration()
        this.publish({ phase: 'failed', errorCode: response.error.code, errorMessage: response.error.message, batchId: null })
        return fail(response.error.code, response.error.message)
      }
    } catch (error) {
      // 创建批次结果未知：通过 precheck 的 activeBatchId 找回刚创建的批次并核对身份，绝不直接再建第二个批次
      const recoveredId = await this.recoverCreatedBatchId(client, createBody)
      if (!recoveredId) {
        this.publish({
          phase: 'failed',
          errorCode: 'OUTCOME_UNKNOWN',
          errorMessage: '创建迁移批次的结果未确认，请点击「查询批次状态」核对远端批次，不要直接重复创建。'
        })
        return fail('OUTCOME_UNKNOWN', '创建迁移批次的结果未确认')
      }
      createdId = recoveredId
    }

    if (!createdId) {
      this.publish({
        phase: 'failed',
        errorCode: 'INVALID_SERVER_RESPONSE',
        errorMessage: '远端创建批次响应缺少有效 ID，请点击「查询批次状态」核对。'
      })
      return fail('INVALID_SERVER_RESPONSE', '远端创建批次响应无效')
    }
    pointer = { ...pointer, batchId: createdId }
    this.pointer = pointer
    await this.savePointer(pointer)
    this.publish({ batchId: createdId, switchBlocked: this.computeSwitchBlocked() })
    return await this.uploadAndCommit(client, manifest, 0, 0)
  }

  private async uploadAndCommit(
    client: MigrationHttpClient,
    manifest: SnapshotManifest,
    startChunkIndex: number,
    initialUploadedImages: number
  ): Promise<MigrationResult<MigrationState>> {
    const pointer = this.pointer
    if (!pointer?.batchId) throw new MigrationStepError('MIGRATION_STATE_CONFLICT', '迁移批次指针缺失')
    const batchId = pointer.batchId
    this.publish({ phase: 'uploading', totalChunks: manifest.chunks.length })

    for (const chunk of manifest.chunks) {
      if (chunk.chunkNumber < startChunkIndex) continue
      const bytes = await this.deps.local!.readMigrationStagedFile({ snapshotId: pointer.snapshotId, fileName: chunk.fileName, sha256: chunk.sha256, sizeBytes: chunk.sizeBytes })
      await this.putWithRetries(() =>
        client.request<unknown>({
          method: 'PUT',
          path: `/api/v1/migrations/${batchId}/chunks/${chunk.chunkNumber}`,
          rawBody: bytes,
          contentType: 'application/x-ndjson',
          contentSha256: chunk.sha256,
          timeoutMs: 120_000
        })
      )
      this.publish({ uploadedChunks: chunk.chunkNumber + 1 })
    }

    const uploadedImageIds = new Set(await this.deps.local!.readMigrationProgress(pointer.snapshotId))
    this.publish({ uploadedImages: initialUploadedImages > uploadedImageIds.size ? initialUploadedImages : uploadedImageIds.size })
    for (const image of manifest.images) {
      if (uploadedImageIds.has(image.id)) continue
      const bytes = await this.deps.local!.readMigrationStagedFile({ snapshotId: pointer.snapshotId, fileName: image.fileName, sha256: image.sha256, sizeBytes: image.sizeBytes })
      await this.putWithRetries(() =>
        client.request<unknown>({
          method: 'PUT',
          path: `/api/v1/migrations/${batchId}/images/${image.id}`,
          rawBody: bytes,
          contentType: image.contentType,
          contentSha256: image.sha256,
          timeoutMs: 120_000
        })
      )
      uploadedImageIds.add(image.id)
      await this.deps.local!.writeMigrationProgress({ snapshotId: pointer.snapshotId, uploadedImageIds: [...uploadedImageIds] })
      this.publish({ uploadedImages: uploadedImageIds.size })
    }

    if (this.deps.getActiveSource() !== 'local') {
      throw new MigrationStepError('STALE_DATA_SOURCE', '活动数据源已离开本地，已暂停迁移提交')
    }
    this.publish({ phase: 'committing' })

    let response: RemoteResponse<unknown>
    try {
      response = await client.request<unknown>({
        method: 'POST',
        path: `/api/v1/migrations/${batchId}/commit`,
        body: {},
        timeoutMs: 120_000
      })
    } catch (error) {
      if (isTransportFailure(errorCodeOf(error))) {
        const completed = await this.tryReconcileCompletedCommit(client, batchId)
        if (completed) return { ok: true, value: this.getState() }
      }
      throw error
    }

    if (!response.ok) {
      throw new MigrationStepError(response.error.code, response.error.message)
    }
    await this.completeLocally(response.value)
    return { ok: true, value: this.getState() }
  }

  private async putWithRetries(work: () => Promise<RemoteResponse<unknown>>): Promise<RemoteResponse<unknown>> {
    let lastError: unknown = null
    for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
      try {
        const response = await work()
        if (response.ok) return response
        throw new MigrationStepError(response.error.code, response.error.message)
      } catch (error) {
        lastError = error
        const code = errorCodeOf(error)
        if (error instanceof MigrationStepError || code === 'UNAUTHENTICATED' || code === 'REQUEST_ABORTED') throw error
        if (attempt < MAX_UPLOAD_ATTEMPTS) await this.sleep(200 * attempt)
      }
    }
    throw lastError instanceof Error ? lastError : new Error('远端上传失败')
  }

  private async completeLocally(remoteResult: unknown): Promise<void> {
    const pointer = this.pointer
    const manifest = pointer ? await this.loadManifest(pointer) : null
    const client = await this.deps.getRemoteClient()
    if (client) {
      // 核验远端目录实际总量与迁移结果一致（FR-08 提交后核验）
      const page = await client.request<unknown>({
        method: 'GET',
        path: '/api/v1/goods',
        query: { page: 1, pageSize: 1 },
        timeoutMs: 20_000
      })
      if (!page.ok) throw new MigrationStepError(page.error.code, page.error.message)
      const value = page.value as { overview?: { total?: unknown }; total?: unknown } | null
      const remoteTotal = value?.overview?.total ?? value?.total
      if (typeof remoteTotal !== 'number' || remoteTotal !== (manifest?.goodsCount ?? Number.NaN)) {
        throw new MigrationStepError('MIGRATION_VERIFY_FAILED', '迁移完成后远端货品总数核验不一致，请点击「查询批次状态」复核')
      }
    }
    let summary: MigrationResultSummary
    const resultRecord = remoteResult && typeof remoteResult === 'object' ? (remoteResult as Record<string, unknown>) : {}
    const goodsCount = nonNegativeInt(resultRecord.goodsCount) ?? manifest?.goodsCount ?? 0
    const colorCount = nonNegativeInt(resultRecord.colorCount) ?? manifest?.colorCount ?? 0
    const imageCount = nonNegativeInt(resultRecord.imageCount) ?? manifest?.imageCount ?? 0
    if (manifest && (goodsCount !== manifest.goodsCount || colorCount !== manifest.colorCount)) {
      throw new MigrationStepError('MIGRATION_VERIFY_FAILED', '迁移结果数量与本地快照不一致')
    }
    summary = { goodsCount, colorCount, imageCount }

    const expectedTotals = manifest
      ? { expectedGoodsCount: manifest.goodsCount, expectedColorCount: manifest.colorCount, expectedImageCount: manifest.imageCount, totalChunks: manifest.chunks.length }
      : {}
    await this.clearLocalMigration()
    this.publish({
      phase: 'completed',
      batchId: null,
      ...expectedTotals,
      uploadedChunks: manifest?.chunks.length ?? 0,
      uploadedImages: imageCount,
      percent: 100,
      errorCode: null,
      errorMessage: null,
      canResume: false,
      result: summary,
      switchBlocked: false
    })
  }

  private async tryReconcileCompletedCommit(client: MigrationHttpClient, batchId: string): Promise<boolean> {
    const remote = await this.fetchBatchSafely(client, batchId).catch(() => null)
    if (remote?.status !== 'completed') return false
    try {
      await this.completeLocally(remote.result)
      return true
    } catch {
      return false
    }
  }

  private async handleLostLocalStaging(client: MigrationHttpClient, batchId: string): Promise<MigrationResult<MigrationState>> {
    try {
      await client.request<unknown>({ method: 'DELETE', path: `/api/v1/migrations/${batchId}`, timeoutMs: 20_000 })
      await this.clearLocalMigration()
      this.publish({
        phase: 'failed',
        errorCode: 'MIGRATION_STAGING_LOST',
        errorMessage: '本地迁移暂存快照已不可用，已取消远端未完成批次；请重新预检查后生成新快照。',
        canResume: false,
        switchBlocked: false
      })
      return fail('MIGRATION_STAGING_LOST', '本地暂存快照已丢失，已取消旧远端批次，请重新快照迁移')
    } catch {
      this.publish({
        phase: 'failed',
        errorCode: 'MIGRATION_STAGING_LOST',
        errorMessage: '本地暂存快照丢失且远端旧批次取消未确认，请恢复网络后重试取消，不会伪造续传。',
        canResume: false,
        switchBlocked: this.computeSwitchBlocked()
      })
      return fail('MIGRATION_STAGING_LOST', '本地暂存快照丢失，无法继续断点上传')
    }
  }

  private async recoverCreatedBatchId(
    client: MigrationHttpClient,
    expected: { sourceInstanceId: string; goodsCount: number; colorCount: number; imageCount: number }
  ): Promise<string | null> {
    try {
      const activeId = (await this.remotePrecheck(client)).activeBatchId
      if (!activeId) return null
      const batch = await this.fetchBatchSafely(client, activeId)
      if (
        batch &&
        batch.sourceInstanceId === expected.sourceInstanceId &&
        batch.expectedGoodsCount === expected.goodsCount &&
        batch.expectedColorCount === expected.colorCount &&
        batch.expectedImageCount === expected.imageCount &&
        (batch.status === 'uploading' || batch.status === 'ready')
      ) {
        return batch.id
      }
    } catch {
      // 查询恢复失败按结果未知处理
    }
    return null
  }

  private async remotePrecheck(client: MigrationHttpClient): Promise<RemotePrecheckData> {
    const response = await client.request<unknown>({
      method: 'POST',
      path: '/api/v1/migrations/precheck',
      body: { sourceSchemaVersion: MIGRATION_SOURCE_SCHEMA_VERSION },
      timeoutMs: 15_000
    })
    if (!response.ok) throw new MigrationStepError(response.error.code, response.error.message)
    const parsed = parseRemotePrecheck(response.value)
    if (!parsed) throw new MigrationStepError('INVALID_SERVER_RESPONSE', '远端预检查响应格式不正确')
    return parsed
  }

  private async fetchBatchSafely(client: MigrationHttpClient, batchId: string): Promise<RemoteMigrationBatch | null> {
    const response = await client.request<unknown>({
      method: 'GET',
      path: `/api/v1/migrations/${batchId}`,
      timeoutMs: 15_000
    })
    if (response.ok) {
      const batch = parseRemoteBatch(response.value)
      if (!batch) throw new MigrationStepError('INVALID_SERVER_RESPONSE', '远端批次响应格式不正确')
      return batch
    }
    if (response.status === 404 || response.error.code === 'NOT_FOUND') return null
    throw new MigrationStepError(response.error.code, response.error.message)
  }

  private computeSwitchBlocked(): boolean {
    if (!this.deps.local) return false
    return this.pointer !== null && this.pointer.batchId !== null || this.running
  }

  private async hasUsableStaging(): Promise<boolean> {
    if (!this.pointer) return false
    const manifest = await this.loadManifest(this.pointer)
    return Boolean(manifest && (await this.localFilesPresent(this.pointer, manifest)))
  }

  private async localFilesPresent(_pointer: LocalMigrationPointer, manifest: SnapshotManifest): Promise<boolean> {
    return this.deps.local ? await this.deps.local.hasMigrationSnapshotFiles(manifest) : false
  }

  private async loadManifest(pointer: LocalMigrationPointer): Promise<SnapshotManifest | null> {
    if (!this.deps.local) return null
    try {
      const manifest = await this.deps.local.loadMigrationManifest(pointer.snapshotId)
      if (!manifest || manifest.sourceInstanceId !== pointer.sourceInstanceId) return null
      return manifest
    } catch {
      return null
    }
  }

  private async clearLocalMigration(): Promise<void> {
    const pointer = this.pointer
    this.pointer = null
    if (this.deps.local) {
      await this.deps.local.saveMigrationPointer(null)
      if (pointer) await this.deps.local.discardMigrationSnapshot(pointer.snapshotId)
    }
  }

  private parsePointerText(raw: string | null): LocalMigrationPointer | null {
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as LocalMigrationPointer
      if (parsed?.version !== 1 || !UUID_PATTERN.test(parsed.snapshotId) || typeof parsed.sourceInstanceId !== 'string') return null
      return {
        version: 1,
        snapshotId: parsed.snapshotId,
        sourceInstanceId: parsed.sourceInstanceId,
        batchId: typeof parsed.batchId === 'string' && UUID_PATTERN.test(parsed.batchId) ? parsed.batchId : null,
        ...(typeof parsed.targetKey === 'string' ? { targetKey: parsed.targetKey } : {})
      }
    } catch {
      return null
    }
  }

  private applyInitialLocal(pointer: LocalMigrationPointer | null, manifest: SnapshotManifest | null, filesOk: boolean): void {
    this.pointer = pointer
    this.state = {
      ...this.state,
      batchId: pointer?.batchId ?? null,
      expectedGoodsCount: manifest?.goodsCount ?? 0,
      expectedColorCount: manifest?.colorCount ?? 0,
      expectedImageCount: manifest?.imageCount ?? 0,
      totalChunks: manifest?.chunks.length ?? 0,
      canResume: Boolean(pointer?.batchId && manifest && filesOk),
      switchBlocked: this.computeSwitchBlocked()
    }
  }

  /** 同步端口（纯 Node/测试）在构造内同步完成初始恢复；异步端口走 initialStateReady */
  private initSyncLocalState(): boolean {
    const local = this.deps.local!
    try {
      const raw = local.loadMigrationPointer()
      if (isThenable(raw)) return false
      const pointer = this.parsePointerText(raw)
      const rawManifest = pointer ? local.loadMigrationManifest(pointer.snapshotId) : null
      if (isThenable(rawManifest)) return false
      const manifest = rawManifest && pointer && rawManifest.sourceInstanceId === pointer.sourceInstanceId ? rawManifest : null
      const rawFiles = manifest ? local.hasMigrationSnapshotFiles(manifest) : false
      if (isThenable(rawFiles)) return false
      this.applyInitialLocal(pointer, manifest, rawFiles)
      return true
    } catch {
      return false
    }
  }

  private async loadInitialLocalStateAsync(): Promise<void> {
    const local = this.deps.local!
    let pointer: LocalMigrationPointer | null = null
    try {
      pointer = this.parsePointerText(await local.loadMigrationPointer())
    } catch {
      pointer = null
    }
    const manifest = pointer ? await this.loadManifest(pointer) : null
    const filesOk = pointer && manifest ? await this.localFilesPresent(pointer, manifest) : false
    this.applyInitialLocal(pointer, manifest, filesOk)
    this.pointerLoaded = true
    this.publish({ batchId: this.state.batchId, canResume: this.state.canResume })
  }

  private async savePointer(pointer: LocalMigrationPointer): Promise<void> {
    if (this.deps.local) await this.deps.local.saveMigrationPointer(JSON.stringify(pointer))
  }

  private publish(patch: Partial<MigrationState>): void {
    const base = { ...this.state, ...patch }
    this.state = {
      ...base,
      running: this.running,
      switchBlocked: patch.switchBlocked ?? this.computeSwitchBlocked(),
      percent: this.computePercent(base),
      updatedAt: new Date(this.now()).toISOString()
    }
    if (this.onState) {
      try {
        this.onState(this.getState())
      } catch {
        // 窗口广播失败不中断迁移主流程
      }
    }
  }

  private computePercent(state: MigrationState): number {
    if (state.phase === 'completed') return 100
    if (state.phase === 'committing') return 96
    if (state.phase === 'snapshot' || state.phase === 'precheck') return 2
    if (state.phase === 'uploading') {
      const total = state.totalChunks + state.expectedImageCount
      if (total === 0) return 95
      const done = Math.min(total, state.uploadedChunks + state.uploadedImages)
      return Math.min(95, Math.round((done / total) * 95))
    }
    return state.phase === 'idle' || state.phase === 'failed' || state.phase === 'cancelled' ? 0 : state.percent
  }
}

