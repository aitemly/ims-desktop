import { REMOTE_SOURCE_CAPABILITIES } from '@ims/contracts'
import type { AdapterContext, GoodsBackend } from './router.ts'
import { RemoteGoodsDataAccess, RemoteGoodsError } from './remote-goods.ts'
import type { RemoteRequester } from './http.ts'

export interface RemoteSessionGoodsBackendOptions {
  readonly remoteService: {
    getState(): Promise<{ status: string }>
    getSessionContextKey(): string
    authenticatedClient(): RemoteRequester
  }
  /** 测试可注入自定义后端工厂；生产默认使用 RemoteGoodsDataAccess */
  readonly createDelegate?: (requester: RemoteRequester) => GoodsBackend
}

/**
 * 按当前远端会话绑定的 Remote Adapter（GoodsBackend 后端）。
 * - 每次请求从当前远端会话获取 Requester（Bearer Token 只留在主进程）。
 * - 会话 Token、账户或服务地址变化时丢弃旧实例（含其 ETag 缓存 Map），不在旧会话缓存上写入。
 * - 请求返回时若会话上下文已变，抛 STALE_DATA_SOURCE，防止旧响应污染新会话。
 * - 未认证抛 UNAUTHENTICATED；绝不回退到本地实现。
 */
export function createRemoteSessionGoodsBackend(options: RemoteSessionGoodsBackendOptions): GoodsBackend {
  const { remoteService } = options
  const makeDelegate = options.createDelegate ?? ((requester: RemoteRequester) => new RemoteGoodsDataAccess(requester))

  let cached: { key: string; delegate: GoodsBackend } | null = null

  async function resolve(context: AdapterContext): Promise<{ key: string; delegate: GoodsBackend }> {
    if (context.source !== 'remote') {
      throw new RemoteGoodsError('INVALID_DATA_SOURCE', '远端适配器只处理 remote 来源上下文')
    }
    const key = remoteService.getSessionContextKey()
    const state = await remoteService.getState()
    if (state.status !== 'authenticated') {
      throw new RemoteGoodsError('UNAUTHENTICATED', '远端会话未登录，请先登录远端服务')
    }
    if (key !== remoteService.getSessionContextKey()) {
      throw new RemoteGoodsError('STALE_DATA_SOURCE', '远端会话或服务地址已变更，请重新加载')
    }
    if (!cached || cached.key !== key) {
      cached = { key, delegate: makeDelegate(remoteService.authenticatedClient()) }
    }
    return cached
  }

  async function call<T>(
    context: AdapterContext,
    run: (delegate: GoodsBackend) => Promise<T>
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
    list: (context) => call(context, (d) => d.list(context)),
    listPage: (context, query) => call(context, (d) => d.listPage(context, query)),
    listCartonSizes: (context) => call(context, (d) => d.listCartonSizes(context)),
    create: (context, input) => call(context, (d) => d.create(context, input)),
    update: (context, id, input) => call(context, (d) => d.update(context, id, input)),
    updateStock: (context, id, stocks) => call(context, (d) => d.updateStock(context, id, stocks)),
    remove: (context, id) => call(context, (d) => d.remove(context, id)),
    removeMany: (context, ids) => call(context, (d) => d.removeMany(context, ids)),
    undo: (context) => call(context, (d) => d.undo(context))
  }
}
