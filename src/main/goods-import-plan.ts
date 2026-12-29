import type { Goods, GoodsInput } from '../shared/goods'
import { planGoodsImport as planWithComparer, type GoodsImportPlan } from '@ims/local-service'
import { getDefaultLocalService } from './local-service-host'

export type { GoodsImportPlan }

/** 兼容转发：纯规划逻辑在 @ims/local-service，图片字节比较委托给本地服务的图片存储 */
export function planGoodsImport(inputs: GoodsInput[], current: Goods[]): GoodsImportPlan {
  const images = getDefaultLocalService().images
  return planWithComparer(inputs, current, (change, url) => images.unchanged(change, url))
}
