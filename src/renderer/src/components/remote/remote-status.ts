import type { RemoteConnectionState } from '../../../../shared/remote'

export interface RemoteStatusView {
  title: string
  description: string
}

export function describeRemoteStatus(state: RemoteConnectionState | null): RemoteStatusView {
  switch (state?.status) {
    case 'unconfigured':
      return {
        title: '远端服务尚未配置',
        description: '配置服务地址并登录后，才能进入远端工作区。'
      }
    case 'checking':
      return {
        title: '正在连接远端服务',
        description: '正在校验服务版本和登录会话。'
      }
    case 'authenticated':
      return {
        title: '远端工作区尚未开放',
        description: '远端登录已确认，但当前版本尚未提供远端货品数据能力。'
      }
    case 'unauthenticated':
      return {
        title: '需要登录远端',
        description: '远端会话不存在或已经失效，请重新登录。'
      }
    case 'unavailable':
      return {
        title: '远端服务不可用',
        description: '暂时无法确认远端服务状态，可以重试或修复配置。'
      }
    default:
      return {
        title: '正在读取远端状态',
        description: '远端连接状态尚未确认。'
      }
  }
}
