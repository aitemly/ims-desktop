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

test('login page pre-fills admin without exposing the initial password or catalog', async () => {
  const { LoginPage } = await server.ssrLoadModule('/src/renderer/src/components/LoginPage.tsx')
  const html = renderToStaticMarkup(createElement(LoginPage, { onSession() {} }))
  assert.match(html, /name="username"[^>]*value="admin"/)
  assert.match(html, /name="password"[^>]*value=""/)
  assert.match(html, /autoComplete="username"|autocomplete="username"/)
  assert.match(html, /autoComplete="current-password"|autocomplete="current-password"/)
  assert.doesNotMatch(html, /1234546/)
  assert.doesNotMatch(html, /货品目录|goods-table/)
})

test('change password validation rejects different confirmation values', async () => {
  const { validateChangePassword } = await server.ssrLoadModule('/src/renderer/src/components/ChangePasswordPage.tsx')
  const errors = validateChangePassword({ currentPassword: 'old-password', newPassword: 'new-password', confirmPassword: 'different-password' })
  assert.equal(errors.confirmPassword, '两次输入的新密码不一致')
})

test('change password validation enforces required length and a distinct new password without trimming Unicode', async () => {
  const { validateChangePassword } = await server.ssrLoadModule('/src/renderer/src/components/ChangePasswordPage.tsx')
  assert.equal(validateChangePassword({ currentPassword: '', newPassword: '', confirmPassword: '' }).currentPassword, '请输入当前密码')
  assert.equal(validateChangePassword({ currentPassword: 'old-password', newPassword: '1234567', confirmPassword: '1234567' }).newPassword, '新密码需为 8–128 个字符')
  assert.equal(validateChangePassword({ currentPassword: 'same-password', newPassword: 'same-password', confirmPassword: 'same-password' }).newPassword, '新密码不能与当前密码相同')
  assert.deepEqual(validateChangePassword({ currentPassword: 'old-password', newPassword: ' 新密码 2026 ', confirmPassword: ' 新密码 2026 ' }), {})
})

test('forced change password page has all password fields and no bypass action', async () => {
  const { ChangePasswordPage } = await server.ssrLoadModule('/src/renderer/src/components/ChangePasswordPage.tsx')
  const html = renderToStaticMarkup(createElement(ChangePasswordPage, { onSession() {}, async onLogout() {} }))
  for (const name of ['currentPassword', 'newPassword', 'confirmPassword']) assert.match(html, new RegExp(`name="${name}"`))
  assert.equal((html.match(/autoComplete="new-password"|autocomplete="new-password"/g) ?? []).length, 2)
  assert.doesNotMatch(html, /<button[^>]*>跳过|货品目录/)
})

test('auth gate does not mount protected workspace before the session is known', async () => {
  const { AuthGate } = await server.ssrLoadModule('/src/renderer/src/components/AuthGate.tsx')
  const html = renderToStaticMarkup(createElement(AuthGate, null, () => createElement('div', { className: 'goods-table' }, '货品目录')))
  assert.match(html, /正在确认登录状态/)
  assert.match(html, /role="status"/)
  assert.doesNotMatch(html, /goods-table|货品目录/)
})

test('application entry wraps the goods workspace in the authentication gate', async () => {
  const { default: App } = await server.ssrLoadModule('/src/renderer/src/App.tsx')
  const html = renderToStaticMarkup(createElement(App))
  assert.match(html, /正在确认登录状态/)
  assert.doesNotMatch(html, /货品目录|新增货品/)
})
