import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * 测试静态渲染助手：使用与业务组件同一个 Vite SSR 模块实例的 AdapterProvider，
 * 避免在测试中依赖全局 window.*Api。默认注入纯内存 Mock AdapterClient。
 */
export async function createUiTestRenderer(server, defaultClient) {
  const { AdapterProvider } = await server.ssrLoadModule('/apps/ui/src/context/adapter.tsx')
  let fallbackClient = defaultClient
  if (!fallbackClient) {
    const { createMockAdapterClient } = await import('@ims/mock-service')
    fallbackClient = createMockAdapterClient()
  }
  return {
    render(element, client = fallbackClient) {
      return renderToStaticMarkup(createElement(AdapterProvider, { value: client }, element))
    }
  }
}
