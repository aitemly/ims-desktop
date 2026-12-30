import { createContext, useContext, type ReactNode } from 'react'
import type { AdapterClient } from '@ims/contracts'

const AdapterContext = createContext<AdapterClient | null>(null)

export function AdapterProvider({ value, children }: { value: AdapterClient; children: ReactNode }) {
  return <AdapterContext.Provider value={value}>{children}</AdapterContext.Provider>
}

export function useAdapter(): AdapterClient {
  const client = useContext(AdapterContext)
  if (!client) throw new Error('useAdapter must be used within an AdapterProvider')
  return client
}
