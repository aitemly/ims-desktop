import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { createUiTestRenderer } from './helpers/ui-render.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestViteServer } from './helpers/test-server.mjs'

let server
let renderUi

before(async () => {
  server = await createTestViteServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  renderUi = (await createUiTestRenderer(server)).render
})

after(async () => {
  await server?.close()
})

test('login page pre-fills the configured username without exposing the password or catalog', async () => {
  const { LoginPage } = await server.ssrLoadModule('/apps/ui/src/components/LoginPage.tsx')
  const html = renderUi(createElement(LoginPage, { username: 'alan', onState() {} }))
  assert.match(html, /name="username"[^>]*value="alan"/)
  assert.match(html, /name="password"[^>]*value=""/)
  assert.match(html, /autoComplete="username"|autocomplete="username"/)
  assert.match(html, /autoComplete="current-password"|autocomplete="current-password"/)
  assert.doesNotMatch(html, /货品目录|goods-table/)
})

test('login page shows the invalidation notice passed by the auth gate', async () => {
  const { LoginPage } = await server.ssrLoadModule('/apps/ui/src/components/LoginPage.tsx')
  const html = renderUi(createElement(LoginPage, {
    username: 'alan', onState() {}, notice: '登录状态已失效，请重新登录'
  }))
  assert.match(html, /登录状态已失效，请重新登录/)
  assert.match(html, /role="alert"/)
})

test('auth gate does not mount protected workspace before the auth state is known', async () => {
  const { AuthGate } = await server.ssrLoadModule('/apps/ui/src/components/AuthGate.tsx')
  const html = renderUi(createElement(AuthGate, null, () => createElement('div', { className: 'goods-table' }, '货品目录')))
  assert.match(html, /正在确认登录状态/)
  assert.match(html, /role="status"/)
  assert.doesNotMatch(html, /goods-table|货品目录/)
})

test('auth gate decides between workspace and login page for both login states', async () => {
  const { shouldShowLogin } = await server.ssrLoadModule('/apps/ui/src/components/AuthGate.tsx')
  assert.equal(shouldShowLogin({ loginEnabled: false }), false)
  assert.equal(shouldShowLogin({ loginEnabled: true, username: 'alan', signedIn: false }), true)
  assert.equal(shouldShowLogin({ loginEnabled: true, username: 'alan', signedIn: true }), false)
})

test('application entry wraps the goods workspace in the authentication gate', async () => {
  const { default: App } = await server.ssrLoadModule('/apps/ui/src/App.tsx')
  const html = renderUi(createElement(App))
  assert.match(html, /正在确认登录状态/)
  assert.doesNotMatch(html, /货品目录|新增货品/)
})

test('credential validation accepts password boundaries and allows keeping the existing password', async () => {
  const { validateCredentials } = await server.ssrLoadModule('/apps/ui/src/components/settings/validate-credentials.ts')
  const base = { username: 'alan', requireCurrentPassword: false, requirePassword: false }
  assert.deepEqual(validateCredentials({ ...base, password: '12345678', confirmPassword: '12345678' }), {})
  assert.deepEqual(validateCredentials({ ...base, password: 'a'.repeat(128), confirmPassword: 'a'.repeat(128) }), {})
  assert.deepEqual(validateCredentials({ ...base, password: '', confirmPassword: '' }), {})
})

test('credential validation reports field-specific length, confirmation and current-password errors', async () => {
  const { validateCredentials } = await server.ssrLoadModule('/apps/ui/src/components/settings/validate-credentials.ts')
  const base = { username: 'alan', requireCurrentPassword: true, requirePassword: false, currentPassword: 'old-password' }
  assert.deepEqual(validateCredentials({ ...base, password: '1234567', confirmPassword: '1234567' }), {
    password: '密码长度应为 8–128 位'
  })
  assert.deepEqual(validateCredentials({ ...base, password: 'a'.repeat(129), confirmPassword: 'a'.repeat(129) }), {
    password: '密码长度应为 8–128 位'
  })
  assert.deepEqual(validateCredentials({ ...base, password: 'new-password', confirmPassword: 'different-password' }), {
    confirmPassword: '两次输入的密码不一致'
  })
  assert.deepEqual(validateCredentials({ ...base, currentPassword: '', password: '', confirmPassword: '' }), {
    currentPassword: '请输入当前密码'
  })
})

test('credential validation requires a password on first setup and normalizes username rules', async () => {
  const { validateCredentials } = await server.ssrLoadModule('/apps/ui/src/components/settings/validate-credentials.ts')
  const base = { requireCurrentPassword: false, requirePassword: true, password: '', confirmPassword: '' }
  assert.deepEqual(validateCredentials({ ...base, username: ' ' }), { username: '用户名应为 1–64 个字符' })
  assert.deepEqual(validateCredentials({ ...base, username: `${'界'.repeat(64)}`, password: '12345678', confirmPassword: '12345678' }), {})
  assert.deepEqual(validateCredentials({ ...base, username: 'a'.repeat(65), password: '12345678', confirmPassword: '12345678' }), {
    username: '用户名应为 1–64 个字符'
  })
  assert.deepEqual(validateCredentials({ ...base, username: 'alan', password: '', confirmPassword: '' }), {
    password: '请设置登录密码'
  })
})

test('credential field order drives which error is reported and focused first', async () => {
  const { CREDENTIAL_FIELDS, isCredentialField } = await server.ssrLoadModule('/apps/ui/src/components/settings/validate-credentials.ts')
  assert.deepEqual([...CREDENTIAL_FIELDS], ['currentPassword', 'username', 'password', 'confirmPassword'])
  assert.equal(CREDENTIAL_FIELDS.find((field) => field === 'confirmPassword'), 'confirmPassword')
  assert.equal(isCredentialField('password'), true)
  assert.equal(isCredentialField('confirmPassword'), true)
  // 服务端可能返回表单之外的 path，这类错误必须走整表提示而不是字段聚焦
  assert.equal(isCredentialField('auth.loginEnabled'), false)
  assert.equal(isCredentialField(undefined), false)
  assert.equal(isCredentialField(null), false)
})

test('credential draft starts empty on first enablement and pre-fills only an existing account', async () => {
  const { createCredentialDraft, EMPTY_CREDENTIAL_DRAFT } = await server.ssrLoadModule('/apps/ui/src/components/settings/credential-form.ts')
  // 免登录首次开启：用户名为空，避免默认 admin 被直接保存
  assert.deepEqual(createCredentialDraft({ username: null, credentialConfigured: false }), EMPTY_CREDENTIAL_DRAFT)
  assert.equal(createCredentialDraft({ username: 'admin', credentialConfigured: false }).username, '', 'a stale username without credentials is not pre-filled')
  // 已有账户的编辑态回填当前用户名
  assert.deepEqual(createCredentialDraft({ username: 'alan', credentialConfigured: true }), {
    username: 'alan', currentPassword: '', password: '', confirmPassword: ''
  })
})

test('credential draft dirtiness ignores untouched fields and any typed password', async () => {
  const { createCredentialDraft, isCredentialDraftDirty } = await server.ssrLoadModule('/apps/ui/src/components/settings/credential-form.ts')
  const initial = createCredentialDraft({ username: 'alan', credentialConfigured: true })
  assert.equal(isCredentialDraftDirty({ ...initial }, initial), false)
  assert.equal(isCredentialDraftDirty({ ...initial, username: 'alan ' }, initial), true, 'a changed username is unsaved input')
  assert.equal(isCredentialDraftDirty({ ...initial, username: 'alan2' }, initial), true)
  assert.equal(isCredentialDraftDirty({ ...initial, currentPassword: 'old-password' }, initial), true)
  assert.equal(isCredentialDraftDirty({ ...initial, password: '12345678' }, initial), true)
  assert.equal(isCredentialDraftDirty({ ...initial, confirmPassword: '12345678' }, initial), true)
  // 改回初始值后不再算脏
  assert.equal(isCredentialDraftDirty({ ...initial, username: 'alan2' }, createCredentialDraft({ username: 'alan2', credentialConfigured: true })), false)
})
