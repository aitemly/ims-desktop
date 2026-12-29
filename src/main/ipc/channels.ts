/**
 * 桌面宿主通信层的 IPC 通道名常量（Main 与 Preload 共享）。
 * 仅包含纯字符串常量，不导入 electron、Node 内置模块或业务实现；
 * 不属于 @ims/contracts 的业务契约。旧 `src/shared/*` 中的同名导出为短期兼容转发，Task 09 清理。
 */
export const AUTH_CHANNELS = {
  getState: 'auth:get-state',
  login: 'auth:login',
  logout: 'auth:logout',
  setCredentials: 'auth:set-credentials',
  disableLogin: 'auth:disable-login',
  stateChanged: 'auth:state-changed'
} as const

export const GOODS_CHANNELS = {
  list: 'goods:list',
  listPage: 'goods:list-page',
  listCartonSizes: 'goods:list-carton-sizes',
  create: 'goods:create',
  update: 'goods:update',
  updateStock: 'goods:update-stock',
  remove: 'goods:remove',
  removeMany: 'goods:remove-many',
  undo: 'goods:undo'
} as const

export const TRANSFER_CHANNELS = {
  prepareExport: 'goods-transfer:prepare-export',
  saveExport: 'goods-transfer:save-export',
  importTemplate: 'goods-transfer:import-template',
  previewImport: 'goods-transfer:preview-import',
  confirmImport: 'goods-transfer:confirm-import'
} as const

export const SETTINGS_CHANNELS = {
  get: 'settings:get',
  update: 'settings:update',
  changed: 'settings:changed'
} as const

export const DATA_SOURCE_CHANNELS = {
  getState: 'dataSource:get-state',
  switch: 'dataSource:switch',
  changed: 'dataSource:changed',
  acknowledgeUnknown: 'dataSource:acknowledge-unknown',
  precheck: 'dataSource:switch-precheck',
  precheckReply: 'dataSource:switch-precheck-reply'
} as const

export const REMOTE_CHANNELS = {
  getState: 'remote:get-state',
  configure: 'remote:configure',
  check: 'remote:check',
  login: 'remote:login',
  logout: 'remote:logout',
  updateCredentials: 'remote:update-credentials',
  stateChanged: 'remote:state-changed'
} as const

export const MIGRATION_CHANNELS = {
  getState: 'migration:get-state',
  precheck: 'migration:precheck',
  start: 'migration:start',
  cancel: 'migration:cancel',
  reconcile: 'migration:reconcile',
  abandonBatch: 'migration:abandon-batch',
  changed: 'migration:changed'
} as const

export const UPDATE_CHANNELS = {
  getState: 'update:get-state',
  check: 'update:check',
  download: 'update:download',
  install: 'update:install',
  openReleasePage: 'update:open-release-page',
  changed: 'update:changed'
} as const
