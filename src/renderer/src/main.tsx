import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App, AdapterProvider } from '@ims/ui'
import '@ims/ui/styles.css'
import { createDesktopAdapterClient } from './desktop-adapter'

// 桌面客户端在模块生命周期内只创建一次，保证 Provider 引用稳定、订阅生命周期清晰
const adapterClient = createDesktopAdapterClient()

const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element not found')
}

createRoot(rootElement).render(
  <StrictMode>
    <AdapterProvider value={adapterClient}>
      <App />
    </AdapterProvider>
  </StrictMode>
)
