// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export {
  EXPORT_FIELDS, IMPORT_FIELDS, IMPORT_WRITABLE_FIELDS, IMPORT_IMAGE_MAX_TOTAL_BYTES,
  isMeasurementField, importSummaryText, exportValue, isImportImageField
} from '@ims/contracts'
export type {
  ExportDimension, ExportFormat, ExportField, ExportRequest, TransferResult, ExportPreview,
  ImportIssue, ImportField, ImportChange, ImportRow, ImportSummary, ImportResult, ImportPreview
} from '@ims/contracts'
export { TRANSFER_CHANNELS } from '../main/ipc/channels'
export type { GoodsTransferBridge } from '../preload/bridge-types'
