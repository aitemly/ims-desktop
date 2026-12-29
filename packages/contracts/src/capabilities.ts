/**
 * 服务与数据源能力声明：区分“已注册”“已开放”“运行就绪”之外的
 * 具体业务能力（撤销、导入、导出、图片、首次迁移），UI 据此显隐入口，宿主再次校验。
 */
export interface ServiceCapabilities {
  readonly goods: boolean
  readonly stock: boolean
  readonly images: boolean
  readonly undo: boolean
  readonly importExcel: boolean
  readonly exportExcel: boolean
  readonly firstMigration: boolean
}

export type ServiceCapabilityKey = keyof ServiceCapabilities

export type PartialServiceCapabilities = Partial<ServiceCapabilities>

export function createServiceCapabilities(overrides: PartialServiceCapabilities = {}): ServiceCapabilities {
  return {
    goods: overrides.goods ?? false,
    stock: overrides.stock ?? false,
    images: overrides.images ?? false,
    undo: overrides.undo ?? false,
    importExcel: overrides.importExcel ?? false,
    exportExcel: overrides.exportExcel ?? false,
    firstMigration: overrides.firstMigration ?? false
  }
}

export function supportsCapability(capabilities: ServiceCapabilities | undefined, key: ServiceCapabilityKey): boolean {
  return capabilities?.[key] === true
}

export const NO_SOURCE_CAPABILITIES: ServiceCapabilities = Object.freeze(createServiceCapabilities())

export const LOCAL_SOURCE_CAPABILITIES: ServiceCapabilities = Object.freeze(createServiceCapabilities({
  goods: true, stock: true, images: true, undo: true, importExcel: true, exportExcel: true, firstMigration: true
}))

export const REMOTE_SOURCE_CAPABILITIES: ServiceCapabilities = Object.freeze(createServiceCapabilities({
  goods: true, stock: true, images: true, undo: false, importExcel: false, exportExcel: true, firstMigration: false
}))
