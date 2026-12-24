import { RemoteConfigurationError } from './errors'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const MAX_SERVICE_URL_LENGTH = 2048

function invalidUrl(): RemoteConfigurationError {
  return new RemoteConfigurationError('INVALID_REMOTE_URL', '远端服务地址不合法')
}

/**
 * 规范化远端服务地址：仅允许 origin 与可选反向代理 base path。
 * HTTPS 可用于任意主机；HTTP 只允许明确的 loopback 开发地址。
 */
export function normalizeRemoteServiceUrl(value: unknown): string {
  if (typeof value !== 'string') throw invalidUrl()

  const input = value.trim()
  if (input.length === 0 || input.length > MAX_SERVICE_URL_LENGTH) throw invalidUrl()
  if (input.includes('\\') || input.includes('?') || input.includes('#')) throw invalidUrl()

  const schemeSeparator = input.indexOf('://')
  if (schemeSeparator < 0) throw invalidUrl()
  const authority = input.slice(schemeSeparator + 3).split('/')[0]
  if (authority.includes('@')) throw invalidUrl()

  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw invalidUrl()
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalidUrl()
  if (url.hostname.length === 0 || url.username.length > 0 || url.password.length > 0) throw invalidUrl()
  if (url.search.length > 0 || url.hash.length > 0) throw invalidUrl()
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) throw invalidUrl()

  const basePath = url.pathname.replace(/\/+$/, '')
  if (basePath.includes('//')) throw invalidUrl()
  return `${url.origin}${basePath}`
}
