import { REMOTE_SOURCE_CAPABILITIES } from '@ims/contracts'
import type {
  Goods,
  GoodsMutationResult,
  GoodsPage,
  GoodsUndoResult
} from '@ims/contracts'
import type { DataAccessContext, GoodsDataAccess } from '../data-access/types'
import { RemoteGoodsDataAccess, RemoteGoodsError } from '../data-access/remote-goods'
import type { RemoteConnectionService, RemoteRequester } from '../remote/service'

export interface RemoteSessionGoodsBackendOptions {
  readonly remoteService: RemoteConnectionService
  /** 测试可注入自定义后端工厂；生产默认使用 RemoteGoodsDataAccess */
  readonly createDelegate?: (requester: RemoteRequester) => GoodsDataAccess
}

/**
 * 按当前远端会话绑定的 Remote Adapter（GoodsDataAccess 后端）。
 * - 每次请求从当前远端会话获取 Requester（Bearer Token 只留在主进程）。
 * - 会话 Token、账户或服务地址变化时丢弃旧实例（含其 ETag 缓存 Map），不在旧会话缓存上写入。
 * - 请求返回时若会话上下文已变，抛 STALE_DATA_SOURCE，防止旧响应污染新会话。
 * - 未认证抛 UNAUTHENTICATED；绝不回退到本地实现。
 */
export function createRemoteSessionGoodsBackend(options: RemoteSessionGoodsBackendOptions): GoodsDataAccess {
  const { remoteService } = options
  const makeDelegate = options.createDelegate ?? ((requester: RemoteRequester) => new RemoteGoodsDataAccess(requester))

  let cached: { key: string; delegate: GoodsDataAccess } | null = null

  async function resolve(context: DataAccessContext): Promise<{ key: string; delegate: GoodsDataAccess }> {
    if (context.source !== 'remote') {
      throw new RemoteGoodsError('INVALID_DATA_SOURCE', '远端适配器只处理 remote 来源上下文')
    }
    await remoteService.start()
    const state = await remoteService.getState()
    if (state.status !== 'authenticated') {
      throw new RemoteGoodsError('UNAUTHENTICATED', '远端会话未登录，请先登录远端服务')
    }
    const key = remoteService.getSessionContextKey()
    if (!cached || cached.key !== key) {
      cached = { key, delegate: makeDelegate(remoteService.authenticatedClient()) }
    }
    return cached
  }

  async function call<T>(
    context: DataAccessContext,
    run: (delegate: GoodsDataAccess) => T | Promise<T>
  ): Promise<T> {
    const { key, delegate } = await resolve(context)
    const value = await run(delegate)
    if (remoteService.getSessionContextKey() !== key) {
      throw new RemoteGoodsError('STALE_DATA_SOURCE', '远端会话或服务地址已变更，请重新加载')
    }
    return value
  }

  return {
    capabilities: { ...REMOTE_SOURCE_CAPABILITIES },
    list(context): Promise<Goods[]> {
      return call(context, (d) => d.list(context))
    },
    listPage(context, query): Promise<GoodsPage> {
      return call(context, (d) => d.listPage(context, query))
    },
    listCartonSizes(context): Promise<string[]> {
      return call(context, (d) => d.listCartonSizes(context))
    },
    create(context, input): Promise<GoodsMutationResult> {
      return call(context, (d) => d.create(context, input))
    },
    update(context, id, input): Promise<GoodsMutationResult> {
      return call(context, (d) => d.update(context, id, input))
    },
    updateStock(context, id, stocks): Promise<GoodsMutationResult> {
      return call(context, (d) => d.updateStock(context, id, stocks))
    },
    remove(context, id): Promise<void> {
      return call(context, (d) => d.remove(context, id))
    },
    removeMany(context, ids): Promise<void> {
      return call(context, (d) => d.removeMany(context, ids))
    },
    undo(context): Promise<GoodsUndoResult> {
      return call(context, (d) => d.undo(context))
    }
  }
}
