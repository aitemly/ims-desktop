import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createMockService, type MockServiceOptions } from '@ims/mock-service'
import { App, AdapterProvider } from '../index.ts'
import '../styles.css'
import { createBrowserMockFilePlatform } from './file-platform'

function scenarioFromLocation(): MockServiceOptions['scenario'] {
  const scenario = new URLSearchParams(window.location.search).get('scenario')
  if (scenario === 'remote-unavailable' || scenario === 'no-service') return 'remote-unavailable'
  if (scenario === 'empty') return 'empty'
  return 'default'
}

// 单次创建 Mock 实例，Provider 引用稳定；StrictMode 重挂载只触发订阅清理与重建。
const mock = createMockService({
  scenario: scenarioFromLocation(),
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
