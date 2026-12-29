// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export {
  OUTCOME_UNKNOWN_CODE,
  OUTCOME_UNKNOWN_MESSAGE,
  isOutcomeUnknownError,
  GOODS_IMAGE_EXTENSIONS,
  GOODS_IMAGE_MAX_BYTES,
  DEFAULT_COLOR_HEX,
  MEASUREMENT_DECIMALS,
  CARTON_SIZE_MAX_LENGTH,
  normalizeCartonSize,
  volumeFromCartonSize,
  cartonsForStock
} from '@ims/contracts'
export type {
  ColorAttributes, GoodsAttributes, ColorHexSource, ColorNameSource, Color, Goods,
  ColorInput, GoodsImageChange, GoodsInput, ColorStockInput, GoodsMutationResult,
  GoodsUndoResult, GoodsSortField, GoodsSortOrder, GoodsSort, GoodsPageQuery, GoodsOverview, GoodsPage
} from '@ims/contracts'
export { GOODS_CHANNELS } from '../main/ipc/channels'
export type { GoodsBridge } from '../preload/bridge-types'
