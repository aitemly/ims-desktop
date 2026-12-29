import { randomUUID } from 'node:crypto'
import type { GoodsInput } from '@ims/contracts'
import { GOODS_IMAGE_MAX_BYTES } from '@ims/contracts'
import { LocalService } from './service.ts'
import {
  buildImportPreview,
  importTemplateWorkbook,
  inspectImportWorkbookPictures,
  type ImportImageInspection
} from './import-excel.ts'
import {
  LOCAL_RPC_OPERATIONS,
  LOCAL_RPC_PROTOCOL_VERSION,
  RpcPayloadAssembler,
  RpcProtocolError,
  encodeRpcPayload,
  estimateStructuredBytes,
  isLocalRpcOperation,
  isValidRpcRequestId,
  type LocalRpcOperationName,
  type RpcErrorPayload
} from './rpc-protocol.ts'

export interface LocalRpcServerOptions {
  readonly postMessage: (message: unknown) => void
  readonly serviceFactory?: (dataDir: string) => LocalService
  /** 允许测试注入的操作（还需 init 显式携带 enableTestHooks: true） */
  readonly allowTestHooks?: boolean
  readonly onExit?: (code: number) => void
  readonly maxInFlightReads?: number
}

function serializeError(error: unknown): RpcErrorPayload {
  const record = error as { code?: unknown; message?: unknown } | null | undefined
  const message = error instanceof Error ? error.message : typeof record?.message === 'string' ? record.message : String(error)
  const code = typeof record?.code === 'string' && record.code.length > 0 ? record.code : 'LOCAL_OPERATION_FAILED'
  return { code, message: message || '本地操作失败' }
}

/**
 * 纯 Node 本地服务 RPC 服务端：仅处理协议白名单消息，不依赖 Electron 或 process.parentPort。
 * init 后才创建实例（业务库懒打开）；shutdown 时停止接单、取消在途读、排空写入、关闭数据库后再退出。
 */
export function createLocalRpcServer(options: LocalRpcServerOptions): {
  handleMessage(raw: unknown): void
  handleParentDisconnect(): Promise<void>
  getStats(): Record<string, unknown>
} {
  let instanceId: string | null = null
  let service: LocalService | null = null
  let enableTestHooks = false
  let shuttingDown = false
  let shutdownStarted: Promise<void> | null = null
  let closedCleanly = false

  const requestAssembler = new RpcPayloadAssembler(64 * 1024 * 1024, 4, 30_000)
  const activeReads = new Map<string, { controller: AbortController }>()
  const inFlightWrites = new Set<Promise<unknown>>()
  const cancelledIds = new Set<string>()
  const scanCache = new Map<string, { buffer: Uint8Array; expiresAt: number }>()
  const previewCache = new Map<string, { inputs: readonly GoodsInput[]; expiresAt: number }>()
  const maxInFlightReads = options.maxInFlightReads ?? 64
  const MAX_SCAN_CACHE = 2
  const MAX_PREVIEW_CACHE = 4
  const CACHE_TTL_MS = 15 * 60 * 1000

  const send = (msg: Record<string, unknown>) => {
    options.postMessage({ v: LOCAL_RPC_PROTOCOL_VERSION, ...msg })
  }

  const sendResponse = (requestId: string, ok: boolean, result: unknown, error: RpcErrorPayload | undefined, maxResponseBytes: number) => {
    if (!instanceId) return
    if (!ok) {
      send({ type: 'response', instanceId, requestId, ok: false, error })
      return
    }
    try {
      const encoded = encodeRpcPayload(result, maxResponseBytes)
      if (encoded.chunks) {
        send({ type: 'response-start', instanceId, requestId, totalBytes: encoded.totalBytes, chunkCount: encoded.chunks.length })
        encoded.chunks.forEach((data, index) => {
          send({ type: 'response-chunk', instanceId, requestId, index, data })
        })
      } else {
        send({ type: 'response', instanceId, requestId, ok: true, result })
      }
    } catch {
      send({
        type: 'response', instanceId, requestId, ok: false,
        error: { code: 'LOCAL_RPC_PAYLOAD_TOO_LARGE', message: '本地服务返回结果超出消息大小上限' }
      })
    }
  }

  const requireInstance = (): LocalService => {
    if (!service) throw new RpcProtocolError('LOCAL_SERVICE_NOT_STARTED', '本地服务尚未初始化')
    return service
  }

  const readyDatabase = (): LocalService => {
    const svc = requireInstance()
    try {
      svc.initialize()
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      throw new RpcProtocolError('LOCAL_DATA_UNAVAILABLE', `本地业务数据库无法打开：${message}`)
    }
    return svc
  }

  const port = () => requireInstance().migration

  const getStatsInternal = () => ({
    businessDatabaseOpen: service?.isOpen ?? false,
    inFlightWrites: inFlightWrites.size,
    activeReads: activeReads.size,
    previewCacheCount: previewCache.size,
    scanCacheCount: scanCache.size,
    assemblerEntries: requestAssembler.size,
    shuttingDown,
    closedCleanly,
    pid: process.pid
  })

  const pruneCaches = () => {
    const now = Date.now()
    for (const [key, entry] of scanCache) if (entry.expiresAt < now) scanCache.delete(key)
    for (const [key, entry] of previewCache) if (entry.expiresAt < now) previewCache.delete(key)
  }

  const requireContext = (raw: unknown) => {
    const ctx = (raw ?? {}) as { generation?: unknown; undoContextId?: unknown }
    return {
      source: 'local' as const,
      generation: typeof ctx.generation === 'number' ? ctx.generation : 0,
      undoContextId: typeof ctx.undoContextId === 'string' ? ctx.undoContextId : '',
      signal: new AbortController().signal
    }
  }

  const dispatch = async (op: LocalRpcOperationName, payload: unknown, context: unknown, signal: AbortSignal): Promise<unknown> => {
    const svc = requireInstance()
    const baseCtx = { ...requireContext(context), signal }
    const data = (payload ?? {}) as Record<string, unknown>

    switch (op) {
      case 'goods.list': return readyDatabase().goods.list(baseCtx)
      case 'goods.listPage': return readyDatabase().goods.listPage(baseCtx, data.query)
      case 'goods.listCartonSizes': return readyDatabase().goods.listCartonSizes(baseCtx)
      case 'goods.create': return readyDatabase().goods.create(baseCtx, data.input)
      case 'goods.update': return readyDatabase().goods.update(baseCtx, data.id, data.input)
      case 'goods.updateStock': return readyDatabase().goods.updateStock(baseCtx, data.id, data.stocks)
      case 'goods.remove': return readyDatabase().goods.remove(baseCtx, data.id)
      case 'goods.removeMany': return readyDatabase().goods.removeMany(baseCtx, data.ids)
      case 'goods.undo': return readyDatabase().goods.undo(baseCtx)

      case 'import.scan': {
        const bytes = data.bytes
        if (!(bytes instanceof Uint8Array)) throw new RpcProtocolError('INVALID_INPUT', '导入文件必须是字节数组')
        if (bytes.byteLength > 20 * 1024 * 1024) throw new RpcProtocolError('IMPORT_FILE_TOO_LARGE', 'Excel 文件不能超过 20 MB')
        pruneCaches()
        while (scanCache.size >= MAX_SCAN_CACHE) {
          const oldest = scanCache.keys().next().value as string | undefined
          if (!oldest) break
          scanCache.delete(oldest)
        }
        const scanId = randomUUID()
        scanCache.set(scanId, { buffer: bytes, expiresAt: Date.now() + 5 * 60_000 })
        const scanned = await inspectImportWorkbookPictures(bytes)
        return { scanId, pictures: scanned.pictures }
      }

      case 'import.buildPreview': {
        pruneCaches()
        const scanId = typeof data.scanId === 'string' ? data.scanId : ''
        const cached = scanCache.get(scanId)
        if (!cached) throw new RpcProtocolError('IMPORT_PREVIEW_EXPIRED', '导入扫描会话已失效，请重新选择文件预览')
        scanCache.delete(scanId)
        const inspections = (data.inspections ?? {}) as Record<string, ImportImageInspection>
        const pictureErrors = (data.pictureErrors ?? {}) as Record<string, string>
        const svcReady = readyDatabase()
        const result = await buildImportPreview({
          buffer: cached.buffer,
          current: svcReady.listGoods(),
          inspections,
          pictureErrors
        })
        while (previewCache.size >= MAX_PREVIEW_CACHE) {
          const oldest = previewCache.keys().next().value as string | undefined
          if (!oldest) break
          previewCache.delete(oldest)
        }
        const previewHandle = randomUUID()
        previewCache.set(previewHandle, { inputs: result.inputs, expiresAt: Date.now() + CACHE_TTL_MS })
        return { previewHandle, baseline: result.baseline, preview: result.preview }
      }

      case 'import.confirm': {
        pruneCaches()
        const handle = typeof data.previewHandle === 'string' ? data.previewHandle : ''
        const baseline = typeof data.baseline === 'string' ? data.baseline : ''
        const cached = previewCache.get(handle)
        if (!cached) throw new RpcProtocolError('IMPORT_PREVIEW_EXPIRED', '导入预览已过期或已使用，请重新预览')
        const result = await svc.importGoodsBatch(cached.inputs as unknown[], baseline)
        previewCache.delete(handle)
        return result
      }

      case 'import.importBatch': {
        pruneCaches()
        const values = Array.isArray(data.values) ? data.values : []
        const baseline = typeof data.baseline === 'string' ? data.baseline : undefined
        return svc.importGoodsBatch(values, baseline)
      }

      case 'import.discardPreview': {
        if (typeof data.previewHandle === 'string') previewCache.delete(data.previewHandle)
        return { ok: true }
      }
      case 'import.template': return new Uint8Array(await importTemplateWorkbook())

      case 'image.read': {
        const fileName = typeof data.fileName === 'string' ? data.fileName : ''
        const loaded = await svc.readImageData({ fileName })
        if (!loaded || loaded.bytes.byteLength > GOODS_IMAGE_MAX_BYTES) return null
        return loaded
      }

      case 'migration.stats': return port().getMigrationStats()
      case 'migration.getSourceInstanceId': return port().getSourceInstanceId()
      case 'migration.loadPointer': return port().loadMigrationPointer()
      case 'migration.savePointer': await port().saveMigrationPointer((data.value as string | null) ?? null); return { ok: true }
      case 'migration.captureSnapshot': return port().captureMigrationSnapshot(String(data.sourceInstanceId ?? ''))
      case 'migration.loadManifest': return port().loadMigrationManifest(String(data.snapshotId ?? ''))
      case 'migration.hasFiles': return port().hasMigrationSnapshotFiles(data.manifest as never)
      case 'migration.readStagedFile': return port().readMigrationStagedFile(data as { snapshotId: string; fileName: string; sha256: string; sizeBytes: number })
      case 'migration.readProgress': return port().readMigrationProgress(String(data.snapshotId ?? ''))
      case 'migration.writeProgress': await port().writeMigrationProgress(data as unknown as { snapshotId: string; uploadedImageIds: string[] }); return { ok: true }
      case 'migration.discardSnapshot': await port().discardMigrationSnapshot(String(data.snapshotId ?? '')); return { ok: true }

      case 'control.health': {
        if (data.verifyDatabase === true) {
          const ready = readyDatabase()
          const row = ready.database.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
          if (!row || row.quick_check !== 'ok') throw new RpcProtocolError('LOCAL_DATA_UNAVAILABLE', '本地业务数据库完整性检查未通过')
          return { ok: true, businessDatabaseOpen: ready.isOpen, quickCheck: 'ok' }
        }
        return { ok: true, businessDatabaseOpen: svc.isOpen }
      }
      case 'control.status': return getStatsInternal()
      case 'control.closeDatabase':
        await Promise.allSettled([...inFlightWrites])
        svc.close()
        closedCleanly = true
        return { ok: true, businessDatabaseOpen: false }

      case 'test.delayRead': {
        if (!enableTestHooks || !options.allowTestHooks) throw new RpcProtocolError('LOCAL_RPC_UNKNOWN_OPERATION', '测试钩子未启用')
        const ms = Math.min(30_000, Math.max(0, Number(data.ms) || 0))
        const tag = typeof data.tag === 'string' ? data.tag : ''
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms)
          const onAbort = () => { clearTimeout(timer); reject(new RpcProtocolError('REQUEST_ABORTED', '读取已取消')) }
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        })
        signal.throwIfAborted()
        return { delayed: true, tag }
      }
      case 'test.delayWrite': {
        if (!enableTestHooks || !options.allowTestHooks) throw new RpcProtocolError('LOCAL_RPC_UNKNOWN_OPERATION', '测试钩子未启用')
        const ms = Math.min(30_000, Math.max(0, Number(data.ms) || 0))
        await new Promise((resolve) => setTimeout(resolve, ms))
        if (data.action === 'create' && data.input) return readyDatabase().goods.create(baseCtx, data.input)
        return { completed: true }
      }
    }
  }

  const startRequest = (requestId: string, op: LocalRpcOperationName, context: unknown, payload: unknown) => {
    if (!instanceId || shuttingDown || !service) {
      sendResponse(requestId, false, undefined, {
        code: shuttingDown ? 'LOCAL_SERVICE_STOPPING' : 'LOCAL_SERVICE_NOT_STARTED',
        message: shuttingDown ? '本地服务正在停止，不再接收新业务请求' : '本地服务尚未初始化'
      }, LOCAL_RPC_OPERATIONS[op].maxResponseBytes)
      return
    }
    const spec = LOCAL_RPC_OPERATIONS[op]
    if (spec.kind === 'read') {
      if (activeReads.size >= maxInFlightReads) {
        sendResponse(requestId, false, undefined, { code: 'LOCAL_RPC_BUSY', message: '本地并发读取已达上限，请稍后重试' }, spec.maxResponseBytes)
        return
      }
      const controller = new AbortController()
      activeReads.set(requestId, { controller })
      void (async () => {
        try {
          const result = await dispatch(op, payload, context, controller.signal)
          if (controller.signal.aborted || cancelledIds.has(requestId)) {
            sendResponse(requestId, false, undefined, { code: 'REQUEST_ABORTED', message: '读取已取消' }, spec.maxResponseBytes)
          } else {
            sendResponse(requestId, true, result, undefined, spec.maxResponseBytes)
          }
        } catch (error) {
          sendResponse(requestId, false, undefined, serializeError(error), spec.maxResponseBytes)
        } finally {
          activeReads.delete(requestId)
          cancelledIds.delete(requestId)
        }
      })()
      return
    }

    const work = (async () => {
      try {
        const result = await dispatch(op, payload, context, new AbortController().signal)
        sendResponse(requestId, true, result, undefined, spec.maxResponseBytes)
      } catch (error) {
        sendResponse(requestId, false, undefined, serializeError(error), spec.maxResponseBytes)
      }
    })()
    if (spec.kind === 'write') {
      inFlightWrites.add(work)
      void work.finally(() => { inFlightWrites.delete(work) })
    }
  }

  const executeShutdown = (requestId: string, allowExit: boolean): Promise<void> => {
    if (shutdownStarted) return shutdownStarted
    shutdownStarted = (async () => {
      shuttingDown = true
      requestAssembler.clear()
      for (const read of activeReads.values()) read.controller.abort()
      await Promise.allSettled([...inFlightWrites])
      let closeOk = true
      let closeError = ''
      try {
        service?.close()
      } catch (error) {
        closeOk = false
        closeError = error instanceof Error ? error.message : String(error)
      }
      closedCleanly = closeOk
      send({ type: 'shutdown-ack', instanceId: instanceId ?? '', requestId, ok: closeOk, ...(closeError ? { error: closeError } : {}) })
      if (allowExit) setTimeout(() => options.onExit?.(closeOk ? 0 : 1), 25)
    })()
    return shutdownStarted
  }

  send({ type: 'hello', protocolVersion: LOCAL_RPC_PROTOCOL_VERSION, childId: randomUUID(), pid: process.pid })

  return {
    handleMessage(raw: unknown): void {
      try {
        if (!raw || typeof raw !== 'object') return
        const msg = raw as Record<string, unknown>

        if (msg.type === 'init') {
          if (msg.protocolVersion !== LOCAL_RPC_PROTOCOL_VERSION) {
            options.postMessage({ v: LOCAL_RPC_PROTOCOL_VERSION, type: 'init-ack', ok: false, instanceId: '', error: { code: 'LOCAL_RPC_PROTOCOL_MISMATCH', message: '本地服务协议版本不兼容' } })
            setTimeout(() => options.onExit?.(1), 20)
            return
          }
          if (instanceId) return
          const nextDir = typeof msg.dataDir === 'string' ? msg.dataDir : ''
          const nextInstance = typeof msg.instanceId === 'string' ? msg.instanceId : ''
          if (!nextDir || nextInstance.length < 8) return
          instanceId = nextInstance
          enableTestHooks = msg.enableTestHooks === true
          service = options.serviceFactory ? options.serviceFactory(nextDir) : new LocalService({ dataDir: nextDir })
          send({ type: 'init-ack', instanceId, ok: true, pid: process.pid })
          return
        }

        // 所有后续消息必须匹配当前 instanceId，拒绝旧实例迟到消息
        if (!instanceId || msg.instanceId !== instanceId) return

        if (msg.type === 'cancel') {
          const id = msg.requestId
          if (!isValidRpcRequestId(id)) return
          cancelledIds.add(id)
          if (cancelledIds.size > 512) cancelledIds.delete(cancelledIds.values().next().value as string)
          requestAssembler.drop(id)
          activeReads.get(id)?.controller.abort()
          return
        }

        if (msg.type === 'shutdown') {
          const rid = isValidRpcRequestId(msg.requestId) ? msg.requestId : 'shutdown'
          void executeShutdown(rid, true)
          return
        }

        if (msg.type === 'request-start') {
          const rid = msg.requestId
          if (!isValidRpcRequestId(rid) || cancelledIds.has(rid) || shuttingDown) return
          const op = msg.op
          if (!isLocalRpcOperation(op)) {
            sendResponse(rid, false, undefined, { code: 'LOCAL_RPC_UNKNOWN_OPERATION', message: '未在操作白名单中的请求已拒绝' }, 1024)
            return
          }
          const maxBytes = LOCAL_RPC_OPERATIONS[op].maxRequestBytes
          if (typeof msg.totalBytes !== 'number' || msg.totalBytes > maxBytes) {
            sendResponse(rid, false, undefined, { code: 'LOCAL_RPC_PAYLOAD_TOO_LARGE', message: '请求超过允许大小上限' }, LOCAL_RPC_OPERATIONS[op].maxResponseBytes)
            return
          }
          try {
            requestAssembler.start(rid, msg.totalBytes, msg.chunkCount)
          } catch (error) {
            requestAssembler.drop(rid)
            sendResponse(rid, false, undefined, serializeError(error), LOCAL_RPC_OPERATIONS[op].maxResponseBytes)
          }
          return
        }

        if (msg.type === 'request-chunk') {
          const rid = msg.requestId
          if (!isValidRpcRequestId(rid) || cancelledIds.has(rid) || shuttingDown) return
          try {
            const done = requestAssembler.push(rid, msg.index, msg.data)
            if (done.complete) {
              const req = done.value as { op: unknown; context: unknown; payload: unknown } | null
              if (!req || !isLocalRpcOperation(req.op)) {
                sendResponse(rid, false, undefined, { code: 'LOCAL_RPC_UNKNOWN_OPERATION', message: '未在操作白名单中的请求已拒绝' }, 1024)
                return
              }
              startRequest(rid, req.op, req.context, req.payload)
            }
          } catch (error) {
            requestAssembler.drop(rid)
            sendResponse(rid, false, undefined, serializeError(error), 4096)
          }
          return
        }

        if (msg.type === 'request') {
          const rid = msg.requestId
          if (!isValidRpcRequestId(rid)) return
          if (!isLocalRpcOperation(msg.op)) {
            sendResponse(rid, false, undefined, { code: 'LOCAL_RPC_UNKNOWN_OPERATION', message: '未在操作白名单中的请求已拒绝' }, 1024)
            return
          }
          const spec = LOCAL_RPC_OPERATIONS[msg.op]
          if (estimateStructuredBytes(msg.payload) > spec.maxRequestBytes) {
            sendResponse(rid, false, undefined, { code: 'LOCAL_RPC_PAYLOAD_TOO_LARGE', message: '请求超过允许大小上限' }, spec.maxResponseBytes)
            return
          }
          startRequest(rid, msg.op, msg.context, msg.payload)
        }
      } catch {
        // 非协议消息忽略，不让异常杀死子进程
      }
    },

    async handleParentDisconnect(): Promise<void> {
      if (shutdownStarted) return shutdownStarted
      shutdownStarted = (async () => {
        shuttingDown = true
        requestAssembler.clear()
        for (const read of activeReads.values()) read.controller.abort()
        const drainTimer = new Promise((resolve) => setTimeout(resolve, 2000))
        await Promise.race([Promise.allSettled([...inFlightWrites]), drainTimer])
        try { service?.close() } catch { /* 忽略 */ }
        options.onExit?.(0)
      })()
      return shutdownStarted
    },

    getStats: getStatsInternal
  }
}
