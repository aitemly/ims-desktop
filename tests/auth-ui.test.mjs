import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

let server

before(async () => {
  server = await createServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
})

after(async () => {
  await server?.close()
})

test('login page pre-fills the configured username without exposing the password or catalog', async () => {
  const { LoginPage } = await server.ssrLoadModule('/src/renderer/src/components/LoginPage.tsx')
  const html = renderToStaticMarkup(createElement(LoginPage, { username: 'alan', onState() {} }))
  assert.match(html, /name="username"[^>]*value="alan"/)
  assert.match(html, /name="password"[^>]*value=""/)
  assert.match(html, /autoComplete="username"|autocomplete="username"/)
  assert.match(html, /autoComplete="current-password"|autocomplete="current-password"/)
  assert.doesNotMatch(html, /货品目录|goods-table/)
})

test('login page shows the invalidation notice passed by the auth gate', async () => {
  const { LoginPage } = await server.ssrLoadModule('/src/renderer/src/components/LoginPage.tsx')
  const html = renderToStaticMarkup(createElement(LoginPage, {
    username: 'alan', onState() {}, notice: '登录状态已失效，请重新登录'
  }))
  assert.match(html, /登录状态已失效，请重新登录/)
  assert.match(html, /role="alert"/)
})

test('auth gate does not mount protected workspace before the auth state is known', async () => {
  const { AuthGate } = await server.ssrLoadModule('/src/renderer/src/components/AuthGate.tsx')
  const html = renderToStaticMarkup(createElement(AuthGate, null, () => createElement('div', { className: 'goods-table' }, '货品目录')))
  assert.match(html, /正在确认登录状态/)
  assert.match(html, /role="status"/)
  assert.doesNotMatch(html, /goods-table|货品目录/)
})

test('auth gate decides between workspace and login page for both login states', async () => {
  const { shouldShowLogin } = await server.ssrLoadModule('/src/renderer/src/components/AuthGate.tsx')
  assert.equal(shouldShowLogin({ loginEnabled: false }), false)
  assert.equal(shouldShowLogin({ loginEnabled: true, username: 'alan', signedIn: false }), true)
  assert.equal(shouldShowLogin({ loginEnabled: true, username: 'alan', signedIn: true }), false)
})

test('application entry wraps the goods workspace in the authentication gate', async () => {
  const { default: App } = await server.ssrLoadModule('/src/renderer/src/App.tsx')
  const html = renderToStaticMarkup(createElement(App))
  assert.match(html, /正在确认登录状态/)
  assert.doesNotMatch(html, /货品目录|新增货品/)
})
