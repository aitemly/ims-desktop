// 纯类型与纯函数契约层入口：禁止在此文件引入 Electron、Node 内置模块、React 或宿主代码。
export {
  API_ERROR_CODES,
  OUTCOME_UNKNOWN_CODE,
  OUTCOME_UNKNOWN_MESSAGE,
  fromApiResult,
  fromRemoteResult,
  fromTransferResult,
  isOutcomeUnknownError,
  runAsContractResult,
  toApiFailure,
  toContractError
} from './api.ts'
export type {
  ApiErrorCode,
  ApiFailure,
  ApiResult,
  AuthResult,
  ContractError,
  ContractResult,
  SettingsResult
} from './api.ts'

export type {
  DisableLoginRequest,
  LoginRequest,
  SetCredentialsRequest,
  AuthState
} from './auth.ts'

export type {
  AppSettings,
  AuthSettings,
  SettingsMutation,
  SettingsPatch,
  UpdateSettings,
  WritableSettings
} from './settings.ts'

export {
  CARTON_SIZE_MAX_LENGTH,
  DEFAULT_COLOR_HEX,
  GOODS_IMAGE_EXTENSIONS,
  GOODS_IMAGE_MAX_BYTES,
  MEASUREMENT_DECIMALS,
  cartonsForStock,
  fromGoodsMutationResult,
  fromGoodsUndoResult,
  goodsImageFileName,
  goodsImageUrl,
  isGoodsImageFileName,
  normalizeCartonSize,
  volumeFromCartonSize
} from './goods.ts'
export type {
  Color,
  ColorAttributes,
  ColorHexSource,
  ColorInput,
  ColorNameSource,
  ColorStockInput,
  Goods,
  GoodsAttributes,
  GoodsImageChange,
  GoodsInput,
  GoodsMutationResult,
  GoodsOverview,
  GoodsPage,
  GoodsPageQuery,
  GoodsSort,
  GoodsSortField,
  GoodsSortOrder,
  GoodsUndoResult
} from './goods.ts'

export type { GoodsRecord, ColorRecord } from './records.ts'

export {
  EXPORT_FIELDS,
  IMPORT_FIELDS,
  IMPORT_IMAGE_MAX_TOTAL_BYTES,
  IMPORT_WRITABLE_FIELDS,
  exportValue,
  importSummaryText,
  isImportImageField,
  isMeasurementField
} from './goods-transfer.ts'
export type {
  ExportDimension,
  ExportField,
  ExportFormat,
  ExportPreview,
  ExportRequest,
  ImportChange,
  ImportField,
  ImportIssue,
  ImportPreview,
  ImportResult,
  ImportRow,
  ImportSummary,
  TransferResult
} from './goods-transfer.ts'

export {
  DEFAULT_PDF_OPTIONS,
  decoratePdfHtml,
  normalizePdfOptions,
  pdfExportTime
} from './pdf-export.ts'
export type { PdfExportOptions } from './pdf-export.ts'

export {
  DATA_SOURCE_ERROR_CODES,
  formatPrecheckBlockers,
  isDataSource,
  isDataSourceTransitionReadError
} from './data-source.ts'
export type {
  DataSource,
  DataSourceErrorCode,
  DataSourcePhase,
  DataSourceState,
  DataSourceSwitchInput,
  SwitchPrecheckOutcome,
  SwitchPrecheckReply,
  SwitchPrecheckRequest
} from './data-source.ts'

export { fromMigrationResult, LOCAL_SOURCE_INSTANCE_METADATA_KEY, MIGRATION_POINTER_METADATA_KEY, MIGRATION_SOURCE_SCHEMA_VERSION } from './migration.ts'
export type {
  MigrationPhase,
  MigrationPrecheckInfo,
  MigrationResult,
  MigrationResultSummary,
  MigrationState
} from './migration.ts'

export type {
  ConfigureRemoteRequest,
  RemoteConnectionError,
  RemoteConnectionState,
  RemoteConnectionStatus,
  RemoteCredentialsRequest,
  RemoteLoginRequest,
  RemoteResult
} from './remote.ts'

export { UPDATE_RELEASE_OWNER, UPDATE_RELEASE_REPO, UPDATE_RELEASES_PAGE_URL, releaseTagUrl } from './update.ts'
export type { UpdateProgress, UpdateState, UpdateStatus } from './update.ts'

export type { RuntimeVersions } from './runtime.ts'

export { createServiceCapabilities, LOCAL_SOURCE_CAPABILITIES, NO_SOURCE_CAPABILITIES, REMOTE_SOURCE_CAPABILITIES, supportsCapability } from './capabilities.ts'
export type { PartialServiceCapabilities, ServiceCapabilities, ServiceCapabilityKey } from './capabilities.ts'

export { APP_DESCRIPTION, APP_DISPLAY_NAME } from './app-info.ts'
export { dominantHex } from './dominant-color.ts'

export { createSubscriptionGroup } from './events.ts'
export type {
  AdapterEventMap,
  AdapterEventName,
  EventListener,
  EventSubscriber,
  SubscriptionGroup,
  Unsubscribe
} from './events.ts'

export type {
  AdapterClient,
  AuthClient,
  BusinessClients,
  DataSourceClient,
  GoodsClient,
  GoodsTransferClient,
  MigrationClient,
  PlatformClients,
  RemoteClient,
  RuntimeClient,
  SettingsClient,
  UpdateClient
} from './clients.ts'

export type { GoodsImportParseResult, ImportImageInspection, ImportImageInspector } from './goods-transfer.ts'
export type {
  LocalMigrationStagingPort,
  SnapshotManifest,
  SnapshotManifestChunk,
  SnapshotManifestImage
} from './migration.ts'
