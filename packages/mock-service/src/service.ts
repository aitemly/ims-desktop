import {
  LOCAL_SOURCE_CAPABILITIES,
  NO_SOURCE_CAPABILITIES,
  REMOTE_SOURCE_CAPABILITIES,
  formatPrecheckBlockers,
  isDataSource,
  normalizeCartonSize,
  type AdapterClient,
  type ApiErrorCode,
  type ApiResult,
  type AppSettings,
  type AuthState,
  type ConfigureRemoteRequest,
  type DataSource,
  type DataSourceState,
  type DisableLoginRequest,
  type Goods,
  type GoodsInput,
  type GoodsMutationResult,
  type GoodsUndoResult,
  type ImportPreview,
  type ImportResult,
  type LoginRequest,
  type MigrationPrecheckInfo,
  type MigrationResult,
  type MigrationState,
  type RemoteConnectionState,
  type RemoteCredentialsRequest,
  type RemoteLoginRequest,
  type RemoteResult,
  type ServiceCapabilities,
  type SetCredentialsRequest,
  type SettingsMutation,
  type SettingsPatch,
  type Unsubscribe,
  type UpdateState
} from '@ims/contracts'
import {
  buildGoodsFromInput,
  copyGoodsList,
  queryGoodsPage,
  validateGoodsPayload
} from './goods-store.ts'
import {
  DEFAULT_MOCK_IMPORT_CSV,
  buildMockExport,
  buildMockImportPlan,
  toCsv,
  type MockPlannedImport
} from './transfer-mock.ts'
import type { ExportRequest, PdfExportOptions } from '@ims/contracts'

export interface MockSavedFile {
  readonly fileName: string
  readonly content: string | Uint8Array
  readonly mimeType: string
}

/** 浏览器文件能力由入口注入；不提供时记录到内存 savedFiles，方便纯 Node 测试断言。 */
export interface MockFilePlatform {
  readonly saveFile?: (file: MockSavedFile) => Promise<{ canceled: boolean; filePath?: string }>
  readonly openFile?: (options: { extensions: readonly string[] }) => Promise<{ fileName: string; text: string } | null>
}

export interface MockServiceOptions {
  readonly goods?: readonly Goods[]
  readonly seedDefaultGoods?: boolean
  readonly remoteAvailable?: boolean
  readonly scenario?: 'default' | 'empty' | 'remote-unavailable' | 'no-backend' | 'unselected'
  readonly initialDataSource?: DataSource
  readonly initialLogin?: { username: string; password: string; loginEnabled: boolean }
  readonly autoCheckDefault?: boolean
  readonly initialRemoteAuth?: { serviceUrl: string; username: string }
  readonly filePlatform?: MockFilePlatform
  readonly failureHook?: (method: string) => Error | void
}

export interface MockFailureRule {
  readonly failure: string | { readonly code?: string; readonly message: string }
  remaining: number
}

export interface MockControls {
  readonly getGoods: () => Goods[]
  readonly getSavedFiles: () => readonly MockSavedFile[]
  readonly listenerCount: (event: string) => number
  readonly failNext: (method: string, failure: string | { code?: string; message: string }, times?: number) => void
  readonly clearFailures: () => void
  readonly setRemoteAvailable: (available: boolean) => void
}

export interface MockServiceInstance {
  readonly client: AdapterClient
  readonly capabilities: { readonly local: ServiceCapabilities; readonly remote: ServiceCapabilities }
  readonly controls: MockControls
}

const FIXED_ISO = '2026-12-01T08:00:00.000Z'

function defaultSeedGoods(): Goods[] {
  const specs = [
    { article: 'MOCK-001', name: '帆布托特包', carton: '45*30*20', capacity: 20, price: 39.9, colors: [['MOCK-001-R', '砖红', '#C81020', 30], ['MOCK-001-N', '藏青', '#1E3A8A', 22]] },
    { article: 'MOCK-002', name: '尼龙折叠收纳包', carton: '50*40*30', capacity: 40, price: 29.5, colors: [['MOCK-002-B', '湖蓝', '#0284C7', 55], ['MOCK-002-G', '军绿', '#15803D', 18]] },
    { article: 'MOCK-003', name: '牛津布电脑内胆', carton: '40*30*15', capacity: 30, price: 49, colors: [['MOCK-003-K', '曜石黑', '#111827', 40]] },
    { article: 'MOCK-004', name: '轻量化妆洗漱包', carton: '', capacity: 0, price: 19.9, colors: [['MOCK-004-P', '雾粉', '#EC4899', 60], ['MOCK-004-W', '米白', '#F5F5DC', 35]] },
    { article: 'MOCK-005', name: '防泼水旅行双肩包', carton: '60*45*35', capacity: 12, price: 129, colors: [['MOCK-005-B', '深海蓝', '#1D4ED8', 24]] },
    { article: 'MOCK-006', name: '随行便携零钱包', carton: '20*15*10', capacity: 50, price: 15.5, colors: [['MOCK-006-Y', '姜黄', '#CA8A04', 100]] }
  ] as const

  return specs.map((spec, index) => {
    const id = index + 1
    const colors = spec.colors.map(([code, colorName, colorHex, stock], ci) => ({
      id: id * 100 + ci + 1,
      code,
      colorName,
      colorNameSource: 'input' as const,
      colorHex,
      colorHexSource: 'input' as const,
      imageUrl: null,
      stock,
      unitPrice: spec.price,
      weight: 0.35
    }))
    return {
      id,
      name: spec.name,
      articleNumber: spec.article,
      imageUrl: null,
      unitPrice: spec.price,
      cartonSize: spec.carton,
      volume: spec.carton === '45*30*20' ? 0.027 : spec.carton === '50*40*30' ? 0.06 : spec.carton === '40*30*15' ? 0.018 : spec.carton === '60*45*35' ? 0.0945 : spec.carton === '20*15*10' ? 0.003 : 0,
      capacity: spec.capacity,
      weight: 0.35,
      stock: colors.reduce((s, c) => s + c.stock, 0),
      colors,
      createdAt: FIXED_ISO,
      updatedAt: new Date(Date.parse(FIXED_ISO) + (index + 1) * 60_000).toISOString()
    }
  })
}

interface Emitter<T> {
  readonly subscribe: (listener: (value: T) => void) => Unsubscribe
  readonly emit: (value: T) => void
  readonly count: () => number
}

function createEmitter<T>(): Emitter<T> {
  const listeners = new Set<(value: T) => void>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
      }
    },
    emit(value) {
      for (const listener of [...listeners]) {
        try { listener(value) } catch { /* 监听器异常不阻断其他窗口订阅 */ }
      }
    },
    count: () => listeners.size
  }
}

function cloneSettings(settings: AppSettings): AppSettings {
  return { auth: { ...settings.auth }, update: { ...settings.update } }
}

function cloneDataSourceState(state: DataSourceState): DataSourceState {
  return { ...state, availableSources: { ...state.availableSources } }
}

function copyRemoteState(state: RemoteConnectionState): RemoteConnectionState {
  return { ...state, error: state.error ? { ...state.error } : null }
}

export function createMockService(options: MockServiceOptions = {}): MockServiceInstance {
  const scenario = options.scenario ?? 'default'
  let goods: Goods[] = scenario === 'empty'
    ? []
    : options.goods
      ? copyGoodsList(options.goods)
      : (options.seedDefaultGoods === false ? [] : defaultSeedGoods())

  let nextGoodsId = goods.reduce((max, g) => Math.max(max, g.id), 0) + 1
  let nextColorId = goods.reduce((max, g) => Math.max(max, ...g.colors.map((c) => c.id)), 1000) + 1
  const undoStack: Array<{ items: Goods[]; label: string }> = []
  let clockTick = 1
  const nextTimestamp = () => {
    clockTick += 1
    return new Date(Date.parse('2026-12-02T08:00:00.000Z') + clockTick * 1000).toISOString()
  }
  const nextUndoContext = () => `mock-undo-${Math.random().toString(36).slice(2, 10)}`

  const failures = new Map<string, MockFailureRule[]>()
  function runHook(method: string): void {
    const queue = failures.get(method)
    if (queue && queue.length > 0) {
      const rule = queue[0]!
      rule.remaining -= 1
      if (rule.remaining <= 0) queue.shift()
      const err = typeof rule.failure === 'string'
        ? new Error(rule.failure)
        : Object.assign(new Error(rule.failure.message), rule.failure.code ? { code: rule.failure.code } : {})
      throw err
    }
    const fromHook = options.failureHook?.(method)
    if (fromHook) throw fromHook
  }

  // 认证与设置
  const initialAccount = options.initialLogin
    ? { username: options.initialLogin.username, password: options.initialLogin.password, version: 1 }
    : null
  let account = initialAccount
  let loginEnabled = options.initialLogin?.loginEnabled ?? false
  if (loginEnabled && !account) loginEnabled = false
  let signedIn = !loginEnabled

  let autoCheck = options.autoCheckDefault ?? true
  const readAuthState = (): AuthState => {
    if (!loginEnabled || !account) return { loginEnabled: false }
    return { loginEnabled: true, username: account.username, signedIn }
  }
  const readSettings = (): AppSettings => ({
    auth: {
      loginEnabled: loginEnabled && account !== null,
      username: account?.username ?? null,
      credentialConfigured: account !== null
    },
    update: { autoCheck }
  })

  const authEvents = createEmitter<AuthState>()
  const settingsEvents = createEmitter<AppSettings>()
  const dsEvents = createEmitter<DataSourceState>()
  const precheckEvents = createEmitter<{ switchRequestId: string; target: DataSource }>()
  const remoteEvents = createEmitter<RemoteConnectionState>()
  const migrationEvents = createEmitter<MigrationState>()
  const updateEvents = createEmitter<UpdateState>()

  function publishAuthAndSettings(): void {
    settingsEvents.emit(cloneSettings(readSettings()))
    authEvents.emit(readAuthState())
  }

  const apiFailure = (code: ApiErrorCode, message: string, path?: string): { ok: false; error: { code: ApiErrorCode; message: string; path?: string } } => ({
    ok: false,
    error: { code, message, ...(path !== undefined ? { path } : {}) }
  })

  // 数据源状态与切换预检查
  const initialActive: DataSource | null = options.initialDataSource !== undefined
    ? options.initialDataSource
    : scenario === 'remote-unavailable' ? 'remote' : (scenario === 'no-backend' || scenario === 'unselected' ? null : 'local')
  const initialRemoteAvailable = scenario === 'remote-unavailable' || scenario === 'no-backend' ? false : (options.remoteAvailable ?? false)
  const initialLocalAvailable = scenario !== 'no-backend'
  const capsFor = (active: DataSource | null, localOk: boolean, remoteOk: boolean) =>
    active === 'local' && localOk ? { ...LOCAL_SOURCE_CAPABILITIES } : active === 'remote' && remoteOk ? { ...REMOTE_SOURCE_CAPABILITIES } : { ...NO_SOURCE_CAPABILITIES }
  let dsState: DataSourceState = {
    active: initialActive,
    generation: 0,
    transitioning: false,
    phase: 'idle',
    availableSources: { local: initialLocalAvailable, remote: initialRemoteAvailable },
    capabilities: capsFor(initialActive, initialLocalAvailable, initialRemoteAvailable),
    undoContextId: nextUndoContext(),
    unknownOutcomeCount: 0
  }
  const pendingPrechecks = new Map<string, (blockers: string[]) => void>()

  function publishDataSource(): void {
    dsEvents.emit(cloneDataSourceState(dsState))
  }

  // 远端连接状态
  let remoteState: RemoteConnectionState = {
    status: 'unconfigured',
    serviceUrl: '',
    username: '',
    sessionExpiresAt: null,
    sessionPersistence: 'memory-only',
    warning: null,
    error: null
  }
  if (options.initialRemoteAuth) {
    remoteState = {
      ...remoteState,
      status: 'authenticated',
      serviceUrl: options.initialRemoteAuth.serviceUrl,
      username: options.initialRemoteAuth.username
    }
  }
  function publishRemote(): void {
    remoteEvents.emit(copyRemoteState(remoteState))
  }

  // 迁移状态（模拟环境不执行真实远端上传）
  let migrationState: MigrationState = {
    phase: 'idle', batchId: null, expectedGoodsCount: 0, expectedColorCount: 0, expectedImageCount: 0,
    totalChunks: 0, uploadedChunks: 0, uploadedImages: 0, percent: 0, errorCode: null, errorMessage: null,
    canResume: false, switchBlocked: false, running: false, result: null, updatedAt: FIXED_ISO
  }
  function failMigration<T>(code: string, message: string): MigrationResult<T> {
    migrationState = { ...migrationState, errorCode: code, errorMessage: message, updatedAt: nextTimestamp() }
    migrationEvents.emit({ ...migrationState })
    return { ok: false, code, message }
  }

  // 更新状态：永不伪造可安装更新
  const updateState: UpdateState = {
    currentVersion: '0.0.0-mock', status: 'unsupported', supported: false,
    unsupportedReason: '当前为浏览器模拟环境，不支持桌面自动更新',
    availableVersion: null, releaseNotes: null, releaseUrl: null, progress: null, error: null,
    lastFailedAction: null, lastCheckTrigger: null, lastCheckedAt: null
  }
  const updateUnavailable = <T,>(message: string): ApiResult<T> => apiFailure('UPDATE_UNAVAILABLE', message)

  // 导入导出预览与令牌（绑定来源、限制大小、确认后失效）
  type Snapshot =
    | { kind: 'export'; request: ExportRequest; fileName: string; textContent: string }
    | { kind: 'import'; fileName: string; plans: MockPlannedImport[] }
  const snapshots = new Map<string, Snapshot>()
  let tokenCounter = 0
  const newToken = () => `mock-token-${++tokenCounter}-${Math.random().toString(36).slice(2, 8)}`

  const savedFiles: MockSavedFile[] = []
  async function persistFile(file: MockSavedFile): Promise<{ canceled: boolean; filePath?: string }> {
    if (options.filePlatform?.saveFile) return options.filePlatform.saveFile(file)
    savedFiles.push(file)
    return { canceled: false, filePath: `mock-downloads/${file.fileName}` }
  }

  function validateInputBasics(input: GoodsInput): GoodsInput | string {
    if (!input || typeof input !== 'object') return '货品参数无效'
    const articleNumber = String(input.articleNumber ?? '').trim()
    const cartonSize = input.cartonSize === '' ? '' : (normalizeCartonSize(input.cartonSize) ?? String(input.cartonSize))
    return {
      ...input,
      articleNumber,
      name: input.name ?? '',
      cartonSize,
      volume: input.volume || 0,
      capacity: input.capacity || 0,
      weight: Number(input.weight || 0),
      image: input.image ?? { kind: 'keep' },
      colors: (input.colors ?? []).map((color) => ({
        ...color,
        colorName: color.colorName ?? '',
        colorNameSource: color.colorNameSource ?? 'input',
        colorHexSource: color.colorHexSource ?? 'auto'
      }))
    }
  }

  const goodsClient: AdapterClient['business']['goods'] = {
    async list() {
      runHook('goods.list')
      return copyGoodsList([...goods].sort((a, b) => b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : b.id - a.id))
    },
    async listPage(query) {
      runHook('goods.listPage')
      return queryGoodsPage(goods, query)
    },
    async listCartonSizes() {
      runHook('goods.listCartonSizes')
      const sizes = new Set<string>()
      for (const item of goods) if (item.cartonSize) sizes.add(item.cartonSize)
      return [...sizes].sort()
    },
    async create(input): Promise<GoodsMutationResult> {
      runHook('goods.create')
      const normalized = validateInputBasics(input)
      if (typeof normalized === 'string') return { ok: false, message: normalized }
      const invalid = validateGoodsPayload(normalized, goods)
      if (invalid) return { ok: false, message: invalid.message }
      const created = buildGoodsFromInput(nextGoodsId++, normalized, undefined, () => nextColorId++, nextTimestamp(), newToken())
      undoStack.push({ items: copyGoodsList(goods), label: `新增货品 ${created.articleNumber}` })
      goods = [created, ...goods]
      return { ok: true, goods: { ...created, colors: [...created.colors] } }
    },
    async update(id, input): Promise<GoodsMutationResult> {
      runHook('goods.update')
      if (!Number.isSafeInteger(id)) return { ok: false, message: '货品 ID 无效' }
      const index = goods.findIndex((g) => g.id === id)
      if (index < 0) return { ok: false, message: '货品不存在或已被删除' }
      const normalized = validateInputBasics(input)
      if (typeof normalized === 'string') return { ok: false, message: normalized }
      const invalid = validateGoodsPayload(normalized, goods, id)
      if (invalid) return { ok: false, message: invalid.message }
      const updated = buildGoodsFromInput(id, normalized, goods[index], () => nextColorId++, nextTimestamp(), newToken())
      undoStack.push({ items: copyGoodsList(goods), label: `编辑货品 ${updated.articleNumber}` })
      const next = [...goods]
      next[index] = updated
      goods = next
      return { ok: true, goods: { ...updated, colors: [...updated.colors] } }
    },
    async updateStock(id, stocks): Promise<GoodsMutationResult> {
      runHook('goods.updateStock')
      const index = goods.findIndex((g) => g.id === id)
      if (index < 0) return { ok: false, message: '货品不存在或已被删除' }
      if (!Array.isArray(stocks) || stocks.length === 0) return { ok: false, message: '库存明细不能为空' }
      const existing = goods[index]!
      const byColorId = new Map(stocks.map((s) => [s.id, s.stock]))
      for (const [cid, stock] of byColorId) {
        if (!existing.colors.some((c) => c.id === cid)) return { ok: false, message: `颜色 ID ${cid} 不属于该货品` }
        if (!Number.isSafeInteger(stock) || stock < 0) return { ok: false, message: '库存须为非负整数' }
      }
      undoStack.push({ items: copyGoodsList(goods), label: `更新库存 ${existing.articleNumber}` })
      const updated: Goods = {
        ...existing,
        colors: existing.colors.map((c) => ({ ...c, stock: byColorId.get(c.id) ?? c.stock })),
        stock: 0,
        updatedAt: nextTimestamp()
      }
      const withStock: Goods = { ...updated, stock: updated.colors.reduce((s, c) => s + c.stock, 0) }
      const next = [...goods]
      next[index] = withStock
      goods = next
      return { ok: true, goods: withStock }
    },
    async remove(id) {
      runHook('goods.remove')
      const exists = goods.some((g) => g.id === id)
      if (!exists) throw new Error('货品不存在或已被删除')
      undoStack.push({ items: copyGoodsList(goods), label: '删除货品' })
      goods = goods.filter((g) => g.id !== id)
    },
    async removeMany(ids) {
      runHook('goods.removeMany')
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new Error('每批需选择 1–100 件货品')
      const target = new Set(ids)
      if (goods.some((g) => target.has(g.id))) {
        undoStack.push({ items: copyGoodsList(goods), label: '批量删除货品' })
        goods = goods.filter((g) => !target.has(g.id))
      }
    },
    async undo(): Promise<GoodsUndoResult> {
      runHook('goods.undo')
      const last = undoStack.pop()
      if (!last) return { ok: false, message: '没有可撤销的操作' }
      goods = copyGoodsList(last.items)
      return { ok: true, summary: `已撤销：${last.label}` }
    }
  }

  const transferClient: AdapterClient['business']['transfer'] = {
    async prepareExport(request: ExportRequest) {
      runHook('transfer.prepareExport')
      const built = buildMockExport(request, goods)
      const token = newToken()
      snapshots.set(token, { kind: 'export', request, fileName: built.fileName, textContent: built.textContent })
      return { ok: true as const, value: { token, html: built.html, goodsCount: built.goodsCount, rowCount: built.rowCount } }
    },
    async saveExport(token: string, _pdfOptions?: PdfExportOptions) {
      runHook('transfer.saveExport')
      const snap = snapshots.get(token)
      if (!snap || snap.kind !== 'export') return { ok: false as const, message: '导出预览已失效，请重新生成预览' }
      snapshots.delete(token)
      const ext = snap.fileName.endsWith('.html') ? 'text/html' : 'text/csv'
      const saved = await persistFile({ fileName: snap.fileName, content: snap.textContent, mimeType: ext })
      return { ok: true as const, value: saved }
    },
    async importTemplate() {
      runHook('transfer.importTemplate')
      const templateHeaders = ['货号', '货品名称', '颜色编码', '颜色名称', '颜色色值', '颜色库存', '货品单价（元）', '颜色单价（元）']
      const sampleRow = ['MOCK-NEW-001', '示例货品', 'MOCK-NEW-001-A', '红色', '#C81020', '10', '25', '25']
      const saved = await persistFile({
        fileName: 'mock-导入模板.csv',
        content: toCsv(templateHeaders, [sampleRow]),
        mimeType: 'text/csv'
      })
      return { ok: true as const, value: saved }
    },
    async previewImport() {
      runHook('transfer.previewImport')
      let file: { fileName: string; text: string } | null = null
      if (options.filePlatform?.openFile) {
        file = await options.filePlatform.openFile({ extensions: ['csv'] })
      } else {
        file = { fileName: 'mock-示例导入.csv', text: DEFAULT_MOCK_IMPORT_CSV }
      }
      if (!file) return { ok: true as const, value: null }
      if (file.text.length > 2 * 1024 * 1024) return { ok: false as const, message: '模拟 CSV 文件过大，请控制在 2 MB 以内' }
      const built = buildMockImportPlan(file.text, goods)
      const token = built.plans.length > 0 && built.preview.issues.length === 0 ? newToken() : null
      if (token) snapshots.set(token, { kind: 'import', fileName: file.fileName, plans: built.plans })
      return {
        ok: true as const,
        value: { ...built.preview, fileName: file.fileName, token } satisfies Omit<ImportPreview, never>
      }
    },
    async confirmImport(token: string): Promise<{ ok: true; value: ImportResult } | { ok: false; message: string }> {
      runHook('transfer.confirmImport')
      const snap = snapshots.get(token)
      if (!snap || snap.kind !== 'import') return { ok: false, message: '预览已失效，请重新选择文件' }
      snapshots.delete(token)
      // 确认前核对基线：涉及的货品在预览后未发生删除/替换（按 article 与既有 id 快照核对）
      for (const plan of snap.plans) {
        const current = goods.find((g) => g.articleNumber === plan.articleNumber)
        if (plan.existingId !== null && (!current || current.id !== plan.existingId)) {
          return { ok: false, message: '相关货品在预览后发生变化，请重新选择文件' }
        }
      }
      let createdGoodsCount = 0
      let updatedGoodsCount = 0
      let createdColorCount = 0
      for (const plan of snap.plans) {
        const current = goods.find((g) => g.articleNumber === plan.articleNumber)
        const result = plan.existingId !== null && current
          ? await goodsClient.update(plan.existingId, { ...plan.input, colors: mergeUnlistedColors(plan.input, current) })
          : await goodsClient.create(plan.input)
        if (!result.ok) return { ok: false, message: result.message }
        if (current) {
          updatedGoodsCount += 1
          const prevCodes = new Set(current.colors.map((c) => c.code))
          createdColorCount += result.goods.colors.filter((c) => !prevCodes.has(c.code)).length
        } else {
          createdGoodsCount += 1
          createdColorCount += result.goods.colors.length
        }
      }
      return {
        ok: true,
        value: {
          createdGoodsCount, updatedGoodsCount, createdColorCount,
          updatedColorCount: 0, unchangedRowCount: 0,
          goodsCount: createdGoodsCount + updatedGoodsCount,
          colorCount: createdColorCount
        }
      }
    }
  }

  function mergeUnlistedColors(input: GoodsInput, current: Goods): GoodsInput['colors'] {
    const listed = new Set(input.colors.map((c) => c.code))
    const extra = current.colors.filter((c) => !listed.has(c.code)).map((c) => ({
      id: c.id, code: c.code, colorName: c.colorName, colorNameSource: c.colorNameSource,
      colorHex: c.colorHex, colorHexSource: c.colorHexSource, stock: c.stock, unitPrice: c.unitPrice, weight: c.weight,
      image: { kind: 'keep' as const }
    }))
    return [...input.colors, ...extra]
  }

  const dataSourceClient: AdapterClient['business']['dataSource'] = {
    async getState() {
      runHook('dataSource.getState')
      return cloneDataSourceState(dsState)
    },
    async switch({ target }) {
      runHook('dataSource.switch')
      if (!isDataSource(target)) {
        throw Object.assign(new Error('未知的数据源'), { code: 'INVALID_DATA_SOURCE' })
      }
      if (dsState.active === target) return cloneDataSourceState(dsState)
      if (!dsState.availableSources[target]) {
        throw Object.assign(new Error(target === 'remote' ? '远端数据暂未开放' : '本地数据暂不可用'), { code: 'REMOTE_DATA_UNAVAILABLE' })
      }
      dsState = { ...dsState, transitioning: true, phase: 'checking' }
      publishDataSource()
      try {
        if (precheckEvents.count() > 0) {
          const switchRequestId = newToken()
          const blockers = await new Promise<string[]>((resolveBlockers) => {
            const timer = setTimeout(() => {
              pendingPrechecks.delete(switchRequestId)
              resolveBlockers(['窗口状态检查超时，请确认所有窗口状态后重试'])
            }, 5000)
            pendingPrechecks.set(switchRequestId, (items) => {
              clearTimeout(timer)
              pendingPrechecks.delete(switchRequestId)
              resolveBlockers(items)
            })
            precheckEvents.emit({ switchRequestId, target })
          })
          if (blockers.length > 0) {
            throw Object.assign(new Error(formatPrecheckBlockers(blockers)), { code: 'DATA_SOURCE_BUSY' })
          }
        }
        dsState = {
          ...dsState,
          active: target,
          generation: dsState.generation + 1,
          transitioning: false,
          phase: 'idle',
          capabilities: capsFor(target, dsState.availableSources.local, dsState.availableSources.remote),
          undoContextId: nextUndoContext()
        }
        publishDataSource()
        return cloneDataSourceState(dsState)
      } catch (error) {
        dsState = { ...dsState, transitioning: false, phase: 'idle' }
        publishDataSource()
        throw error
      }
    },
    onChanged(listener) {
      return dsEvents.subscribe(listener)
    },
    async acknowledgeUnknownOutcomes() {
      dsState = { ...dsState, unknownOutcomeCount: 0 }
      publishDataSource()
      return cloneDataSourceState(dsState)
    },
    onSwitchPrecheck(listener) {
      return precheckEvents.subscribe(listener)
    },
    async replySwitchPrecheck(reply) {
      const resolver = pendingPrechecks.get(reply.switchRequestId)
      if (!resolver) return false
      resolver([...reply.blockers])
      return true
    }
  }

  const migrationClient: AdapterClient['business']['migration'] = {
    async getState() {
      return { ...migrationState }
    },
    async precheck(): Promise<MigrationResult<MigrationPrecheckInfo>> {
      if (dsState.active !== 'local') return failMigration('INVALID_DATA_SOURCE', '首次迁移仅支持从本地数据源发起')
      if (remoteState.status !== 'authenticated') return failMigration('UNAUTHENTICATED', '远端未登录，请先在远端设置中登录后再预检查')
      const info: MigrationPrecheckInfo = {
        localGoodsCount: goods.length,
        localColorCount: goods.reduce((s, g) => s + g.colors.length, 0),
        localImageCount: 0,
        targetEmpty: true, targetGoodsCount: 0, targetColorCount: 0,
        activeBatchId: null, localBatchId: null, resumable: false,
        message: '模拟预检查（不会向真实远端写入）'
      }
      return { ok: true, value: info }
    },
    async start() {
      return failMigration('MOCK_MIGRATION_DISABLED', '浏览器模拟环境不会上传数据到远端，请在桌面端验证首次迁移')
    },
    async cancel() {
      migrationState = { ...migrationState, phase: 'cancelled', running: false, updatedAt: nextTimestamp() }
      migrationEvents.emit({ ...migrationState })
      return { ok: true as const, value: { ...migrationState } }
    },
    async reconcile() {
      return { ok: true as const, value: { ...migrationState } }
    },
    async abandonBatch() {
      migrationState = { ...migrationState, phase: 'idle', batchId: null, switchBlocked: false, updatedAt: nextTimestamp() }
      migrationEvents.emit({ ...migrationState })
      return { ok: true as const, value: { ...migrationState } }
    },
    onChanged(listener) {
      return migrationEvents.subscribe(listener)
    }
  }

  const authClient: AdapterClient['platform']['auth'] = {
    async getState() {
      return readAuthState()
    },
    async login(input: LoginRequest) {
      if (!input || typeof input.username !== 'string' || typeof input.password !== 'string' || !input.username.trim() || !input.password) {
        return apiFailure('INVALID_INPUT', '请输入用户名和密码')
      }
      if (!loginEnabled || !account) return apiFailure('LOGIN_DISABLED', '密码登录未开启')
      if (input.username.trim() !== account.username || input.password !== account.password) {
        return apiFailure('INVALID_CREDENTIALS', '用户名或密码错误')
      }
      signedIn = true
      const state = readAuthState()
      authEvents.emit(state)
      return { ok: true as const, value: state }
    },
    async logout() {
      signedIn = false
      const state = readAuthState()
      authEvents.emit(state)
      return state
    },
    async setCredentials(input: SetCredentialsRequest) {
      if (!input || typeof input.username !== 'string' || input.username.trim().length === 0 || input.username.trim().length > 64) {
        return apiFailure('INVALID_INPUT', '用户名应为 1–64 个字符', 'username')
      }
      if (loginEnabled) {
        if (typeof input.currentPassword !== 'string' || input.currentPassword.length === 0) {
          return apiFailure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
        }
        if (!account || input.currentPassword !== account.password) {
          return apiFailure('INVALID_CREDENTIALS', '当前密码错误', 'currentPassword')
        }
      }
      const nextPassword = input.password ?? account?.password
      if (!nextPassword || nextPassword.length < 8 || nextPassword.length > 128) {
        return apiFailure('INVALID_INPUT', nextPassword ? '密码长度应为 8–128 位' : '请设置登录密码', 'password')
      }
      if (input.confirmPassword !== undefined && nextPassword !== input.confirmPassword) {
        return apiFailure('PASSWORD_MISMATCH', '两次输入的密码不一致', 'confirmPassword')
      }
      const passwordChanged = !account || account.password !== nextPassword
      const accountUsername = input.username.trim()
      if (account && accountUsername !== account.username && input.currentPassword === undefined && loginEnabled) {
        return apiFailure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
      }
      account = {
        username: accountUsername,
        password: nextPassword,
        version: account ? account.version + (passwordChanged ? 1 : 0) : 1
      }
      if (input.enableLogin || loginEnabled) {
        loginEnabled = true
        signedIn = true
      }
      publishAuthAndSettings()
      return {
        ok: true as const,
        value: { settings: readSettings(), auth: readAuthState() } satisfies SettingsMutation
      }
    },
    async disableLogin(input: DisableLoginRequest) {
      if (loginEnabled) {
        if (!input || typeof input.currentPassword !== 'string' || input.currentPassword.length === 0) {
          return apiFailure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
        }
        if (!account || input.currentPassword !== account.password) {
          return apiFailure('INVALID_CREDENTIALS', '当前密码错误', 'currentPassword')
        }
      }
      loginEnabled = false
      signedIn = false
      account = null // 与桌面一致：关闭登录删除凭据
      publishAuthAndSettings()
      return {
        ok: true as const,
        value: { settings: readSettings(), auth: readAuthState() }
      }
    },
    onStateChanged(listener) {
      return authEvents.subscribe(listener)
    }
  }

  const settingsClient: AdapterClient['platform']['settings'] = {
    async get() {
      runHook('settings.get')
      return { ok: true as const, value: cloneSettings(readSettings()) }
    },
    async update(patch: SettingsPatch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return apiFailure('INVALID_INPUT', '设置参数无效')
      }
      for (const key of Object.keys(patch)) {
        if (key !== 'auth' && key !== 'update') return apiFailure('UNKNOWN_SECTION', `未知的设置节：${key}`, key)
      }
      const authPatch = patch.auth
      const updatePatch = patch.update
      if (authPatch && Object.keys(authPatch).some((k) => k !== 'loginEnabled')) {
        return apiFailure('UNKNOWN_FIELD', '未知的认证设置项', `auth.${Object.keys(authPatch).find((k) => k !== 'loginEnabled')}`)
      }
      if (updatePatch && Object.keys(updatePatch).some((k) => k !== 'autoCheck')) {
        return apiFailure('UNKNOWN_FIELD', '未知的更新设置项', `update.${Object.keys(updatePatch).find((k) => k !== 'autoCheck')}`)
      }
      if (authPatch && 'loginEnabled' in authPatch && typeof authPatch.loginEnabled !== 'boolean') {
        return apiFailure('INVALID_INPUT', '登录开关取值不合法', 'auth.loginEnabled')
      }
      if (updatePatch && 'autoCheck' in updatePatch && typeof updatePatch.autoCheck !== 'boolean') {
        return apiFailure('INVALID_INPUT', '自动检查开关取值不合法', 'update.autoCheck')
      }
      if (authPatch && authPatch.loginEnabled === false && loginEnabled) {
        return apiFailure('INVALID_INPUT', '请输入当前密码', 'auth.loginEnabled')
      }
      if (authPatch && authPatch.loginEnabled === true && !account) {
        return apiFailure('CREDENTIALS_NOT_SET', '请先设置登录密码和用户名', 'auth.loginEnabled')
      }

      let authChanged = false
      if (authPatch && authPatch.loginEnabled === true && !loginEnabled) {
        loginEnabled = true
        signedIn = true
        authChanged = true
      }
      if (updatePatch && updatePatch.autoCheck !== undefined) autoCheck = updatePatch.autoCheck
      const value = { settings: cloneSettings(readSettings()), auth: readAuthState() }
      if (authPatch || updatePatch) settingsEvents.emit(cloneSettings(readSettings()))
      if (authChanged) authEvents.emit(readAuthState())
      return { ok: true as const, value }
    },
    onChanged(listener) {
      return settingsEvents.subscribe(listener)
    }
  }

  const remoteFailure = (code: string, message: string): RemoteResult<never> => ({ ok: false, error: { code, message } })

  const remoteClient: AdapterClient['platform']['remote'] = {
    async getState() {
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    async configure(input: ConfigureRemoteRequest) {
      if (!input || typeof input.serviceUrl !== 'string' || !/^https?:\/\/[^\s]+$/i.test(input.serviceUrl.trim())) {
        return remoteFailure('INVALID_REMOTE_URL', '请输入有效的远端服务地址（http/https）')
      }
      const url = input.serviceUrl.trim().replace(/\/+$/, '')
      remoteState = { ...remoteState, serviceUrl: url, username: (input.username ?? '').trim(), status: 'unauthenticated', error: null }
      publishRemote()
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    async check() {
      if (!remoteState.serviceUrl) {
        remoteState = { ...remoteState, status: 'unconfigured' }
      } else if (remoteState.status !== 'authenticated') {
        remoteState = { ...remoteState, status: 'unavailable', warning: null, error: { code: 'MOCK_REMOTE_OFFLINE', message: '模拟环境不会连接真实远端服务' } }
      }
      publishRemote()
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    async login(input: RemoteLoginRequest) {
      if (!remoteState.serviceUrl) return remoteFailure('INVALID_REMOTE_URL', '请先配置远端服务地址')
      if (!input || typeof input.username !== 'string' || !input.username.trim() || typeof input.password !== 'string' || input.password.length < 8) {
        return remoteFailure('INVALID_INPUT', '请输入远端账号和至少 8 位密码')
      }
      // 模拟会话：仅更新内存连接状态，不发起任何网络请求、不持久化凭据
      remoteState = {
        ...remoteState, status: 'authenticated', username: input.username.trim(),
        sessionExpiresAt: null, sessionPersistence: 'none', warning: null, error: null
      }
      publishRemote()
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    async logout() {
      remoteState = { ...remoteState, status: remoteState.serviceUrl ? 'unauthenticated' : 'unconfigured', warning: null }
      publishRemote()
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    async updateCredentials(input: RemoteCredentialsRequest) {
      if (!input || typeof input.currentPassword !== 'string' || input.currentPassword.length === 0) {
        return remoteFailure('INVALID_INPUT', '请输入当前密码')
      }
      remoteState = { ...remoteState, username: input.username.trim() || remoteState.username }
      publishRemote()
      return { ok: true as const, value: copyRemoteState(remoteState) }
    },
    onChanged(listener) {
      return remoteEvents.subscribe(listener)
    }
  }

  const updateClient: AdapterClient['platform']['update'] = {
    async getState() {
      return { ok: true as const, value: { ...updateState } }
    },
    async check() {
      return updateUnavailable('当前环境不支持自动更新')
    },
    async download() {
      return updateUnavailable('当前环境不支持下载安装包')
    },
    async install() {
      return updateUnavailable('当前环境不支持重启安装更新')
    },
    async openReleasePage() {
      return updateUnavailable('模拟环境不跳转外部发布页')
    },
    onChanged(listener) {
      return updateEvents.subscribe(listener)
    }
  }

  const client: AdapterClient = {
    business: {
      goods: goodsClient,
      transfer: transferClient,
      dataSource: dataSourceClient,
      migration: migrationClient
    },
    platform: {
      auth: authClient,
      settings: settingsClient,
      remote: remoteClient,
      update: updateClient,
      runtime: {
        versions: { electron: 'browser-mock', chrome: 'browser', node: 'none' }
      }
    }
  }

  return {
    client,
    capabilities: {
      local: { goods: true, stock: true, images: true, undo: true, importExcel: true, exportExcel: true, firstMigration: true },
      remote: { goods: true, stock: true, images: true, undo: false, importExcel: false, exportExcel: true, firstMigration: false }
    },
    controls: {
      getGoods: () => copyGoodsList(goods),
      getSavedFiles: () => savedFiles.map((f) => ({ ...f })),
      listenerCount: (event) => {
        switch (event) {
          case 'auth.stateChanged': return authEvents.count()
          case 'settings.changed': return settingsEvents.count()
          case 'dataSource.changed': return dsEvents.count()
          case 'dataSource.switchPrecheck': return precheckEvents.count()
          case 'remote.stateChanged': return remoteEvents.count()
          case 'migration.changed': return migrationEvents.count()
          case 'update.changed': return updateEvents.count()
          default: return 0
        }
      },
      failNext(method, failure, times = 1) {
        const list = failures.get(method) ?? []
        list.push({ failure, remaining: Math.max(1, times) })
        failures.set(method, list)
      },
      clearFailures() {
        failures.clear()
      },
      setRemoteAvailable(available) {
        dsState = { ...dsState, availableSources: { ...dsState.availableSources, remote: available }, capabilities: capsFor(dsState.active, dsState.availableSources.local, available) }
        publishDataSource()
      }
    }
  }
}

export function createMockAdapterClient(options: MockServiceOptions = {}): AdapterClient {
  return createMockService(options).client
}
