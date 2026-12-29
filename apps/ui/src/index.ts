import App from './App'

export { App }
export default App
export { AdapterProvider, useAdapter } from './context/adapter'
export {
  extractSwitchErrorMessage,
  goodsErrorFocusSelector,
  mapImportError,
  mapSaveError
} from './model/errors.ts'
export type { SaveErrorView } from './model/errors.ts'
export {
  buildGoodsInput,
  imageExtensionFromName,
  validateGoodsDraftForSubmit
} from './model/goods-payload.ts'
export type { GoodsDraftPayloadInput, ImageBlobLike, ReadImageBytes } from './model/goods-payload.ts'
