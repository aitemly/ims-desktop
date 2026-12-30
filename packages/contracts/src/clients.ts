import type { ApiResult } from './api.ts'
import type {
  AuthState,
  DisableLoginRequest,
  LoginRequest,
  SetCredentialsRequest
} from './auth.ts'
import type {
  DataSourceState,
  DataSourceSwitchInput,
  SwitchPrecheckReply,
  SwitchPrecheckRequest
} from './data-source.ts'
import type {
  Goods,
  GoodsInput,
  GoodsMutationResult,
  GoodsPage,
  GoodsPageQuery,
  GoodsUndoResult,
  ColorStockInput
} from './goods.ts'
import type {
  ExportPreview,
  ExportRequest,
  ImportPreview,
  ImportResult,
  TransferResult
} from './goods-transfer.ts'
import type { PdfExportOptions } from './pdf-export.ts'
import type { MigrationPrecheckInfo, MigrationResult, MigrationState } from './migration.ts'
import type {
  ConfigureRemoteRequest,
  RemoteConnectionState,
  RemoteCredentialsRequest,
  RemoteLoginRequest,
  RemoteResult
} from './remote.ts'
import type { AppSettings, SettingsMutation, SettingsPatch } from './settings.ts'
import type { UpdateState } from './update.ts'
import type { RuntimeVersions } from './runtime.ts'
import type { Unsubscribe } from './events.ts'

/**
 * 业务客户端：货品、库存、导入导出、数据源路由与首次迁移。
 * 入参不含数据源、世代或窗口身份（由受信 Adapter 裁决）；所有方法均为异步接口。
 */
export interface GoodsClient {
  list(): Promise<Goods[]>
  listPage(query: GoodsPageQuery): Promise<GoodsPage>
  listCartonSizes(): Promise<string[]>
  create(input: GoodsInput): Promise<GoodsMutationResult>
  update(id: number, input: GoodsInput): Promise<GoodsMutationResult>
  updateStock(id: number, stocks: ColorStockInput[]): Promise<GoodsMutationResult>
  remove(id: number): Promise<void>
  removeMany(ids: number[]): Promise<void>
  undo(): Promise<GoodsUndoResult>
}

export interface GoodsTransferClient {
  prepareExport(request: ExportRequest): Promise<TransferResult<ExportPreview>>
  saveExport(token: string, pdfOptions?: PdfExportOptions): Promise<TransferResult<{ canceled: boolean; filePath?: string }>>
  importTemplate(): Promise<TransferResult<{ canceled: boolean; filePath?: string }>>
  previewImport(): Promise<TransferResult<ImportPreview | null>>
  confirmImport(token: string): Promise<TransferResult<ImportResult>>
}

export interface DataSourceClient {
  getState(): Promise<DataSourceState>
  switch(input: DataSourceSwitchInput): Promise<DataSourceState>
  onChanged(listener: (state: DataSourceState) => void): Unsubscribe
  acknowledgeUnknownOutcomes(): Promise<DataSourceState>
  onSwitchPrecheck(listener: (request: SwitchPrecheckRequest) => void): Unsubscribe
  replySwitchPrecheck(reply: SwitchPrecheckReply): Promise<boolean>
}

export interface MigrationClient {
  getState(): Promise<MigrationState>
  precheck(): Promise<MigrationResult<MigrationPrecheckInfo>>
  start(): Promise<MigrationResult<MigrationState>>
  cancel(): Promise<MigrationResult<MigrationState>>
  reconcile(): Promise<MigrationResult<MigrationState>>
  abandonBatch(batchId: string): Promise<MigrationResult<MigrationState>>
  onChanged(listener: (state: MigrationState) => void): Unsubscribe
}

export interface BusinessClients {
  readonly goods: GoodsClient
  readonly transfer: GoodsTransferClient
  readonly dataSource: DataSourceClient
  readonly migration: MigrationClient
}

/**
 * 平台客户端：应用锁、应用设置、远端连接会话、自动升级与运行时信息。
 * 所有订阅方法均返回取消订阅函数。
 */
export interface AuthClient {
  getState(): Promise<AuthState>
  login(input: LoginRequest): Promise<ApiResult<AuthState>>
  logout(): Promise<AuthState>
  setCredentials(input: SetCredentialsRequest): Promise<ApiResult<SettingsMutation>>
  disableLogin(input: DisableLoginRequest): Promise<ApiResult<SettingsMutation>>
  onStateChanged(listener: (state: AuthState) => void): Unsubscribe
}

export interface SettingsClient {
  get(): Promise<ApiResult<AppSettings>>
  update(patch: SettingsPatch): Promise<ApiResult<SettingsMutation>>
  onChanged(listener: (settings: AppSettings) => void): Unsubscribe
}

export interface RemoteClient {
  getState(): Promise<RemoteResult<RemoteConnectionState>>
  configure(input: ConfigureRemoteRequest): Promise<RemoteResult<RemoteConnectionState>>
  check(): Promise<RemoteResult<RemoteConnectionState>>
  login(input: RemoteLoginRequest): Promise<RemoteResult<RemoteConnectionState>>
  logout(): Promise<RemoteResult<RemoteConnectionState>>
  updateCredentials(input: RemoteCredentialsRequest): Promise<RemoteResult<RemoteConnectionState>>
  onChanged(listener: (state: RemoteConnectionState) => void): Unsubscribe
}

export interface UpdateClient {
  getState(): Promise<ApiResult<UpdateState>>
  check(): Promise<ApiResult<UpdateState>>
  download(): Promise<ApiResult<UpdateState>>
  install(): Promise<ApiResult<null>>
  openReleasePage(): Promise<ApiResult<null>>
  onChanged(listener: (state: UpdateState) => void): Unsubscribe
}

export interface RuntimeClient {
  readonly versions: RuntimeVersions
}

export interface PlatformClients {
  readonly auth: AuthClient
  readonly settings: SettingsClient
  readonly remote: RemoteClient
  readonly update: UpdateClient
  readonly runtime: RuntimeClient
}

/** UI Provider 注入的统一客户端根对象（UI 不接触 window.*Api、IPC 或 HTTP） */
export interface AdapterClient {
  readonly business: BusinessClients
  readonly platform: PlatformClients
}
