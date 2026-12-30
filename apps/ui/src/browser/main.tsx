import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createMockService } from '@ims/mock-service'
import { App, AdapterProvider } from '../index.ts'
import '../styles.css'
import { createBrowserMockFilePlatform } from './file-platform'

function optionsFromLocation() {
  const scenario = new URLSearchParams(window.location.search).get('scenario')
  if (scenario === 'remote-workspace') {
    return { scenario: 'default' as const, remoteAvailable: true, initialDataSource: 'remote' as const, initialRemoteAuth: { serviceUrl: 'https://mock.example.com', username: 'mock-remote' } }
  }
  if (scenario === 'remote-unavailable') return { scenario: 'remote-unavailable' as const }
  if (scenario === 'no-service' || scenario === 'no-backend') return { scenario: 'no-backend' as const }
  if (scenario === 'unselected') return { scenario: 'unselected' as const }
  if (scenario === 'empty') return { scenario: 'empty' as const }
  return { scenario: 'default' as const }
}

// 单次创建 Mock 实例，Provider 引用稳定；StrictMode 重挂载只触发订阅清理与重建。
const mock = createMockService({
  ...optionsFromLocation(),
  filePlatform: createBrowserMockFilePlatform()
})

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element not found')

createRoot(rootElement).render(
  <StrictMode>
    <AdapterProvider value={mock.client}>
      <App />
    </AdapterProvider>
  </StrictMode>
)
