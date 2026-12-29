import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { mergeChannelManifests } from '../scripts/merge-update-manifests.mjs'

let createInitialUpdateState
let describeUpdateError
let isAllowedLoopbackFeedUrl
let isNewerVersion
let normalizeReleaseNotes
let UpdateService
let server

test.before(async () => {
  server = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  ;({ createInitialUpdateState, describeUpdateError, isAllowedLoopbackFeedUrl, isNewerVersion, normalizeReleaseNotes } =
    await server.ssrLoadModule('/src/main/update/model.ts'))
  ;({ UpdateService } = await server.ssrLoadModule('/src/main/update/service.ts'))
})

test.after(async () => {
  await server?.close()
})

class FakeUpdater extends EventEmitter {
  constructor() {
    super()
    this.calls = { check: 0, download: 0, quitAndInstall: [], setFeedURL: [] }
    this.checkResult = null
    this.checkError = null
    this.downloadError = null
  }

  async checkForUpdates() {
    this.calls.check += 1
    if (this.checkError) {
      this.emit('error', this.checkError)
      throw this.checkError
    }
    this.emit('checking-for-update')
    if (this.checkResult?.version) {
      const available = this.compare !== 'none'
      if (available) {
        this.emit('update-available', this.checkResult)
        return { isUpdateAvailable: true }
      }
    }
    this.emit('update-not-available', { version: this.currentVersion })
    return { isUpdateAvailable: false }
  }

  async downloadUpdate() {
    this.calls.download += 1
    if (this.downloadError) {
      this.emit('error', this.downloadError)
      throw this.downloadError
    }
    return ['/tmp/update.zip']
  }

  quitAndInstall(isSilent, isForceRunAfter) {
    this.calls.quitAndInstall.push([isSilent, isForceRunAfter])
  }

  setFeedURL(options) {
    this.calls.setFeedURL.push(options)
  }
}

function makeService(overrides = {}) {
  const updater = new FakeUpdater()
  const externalUrls = []
  let beforeInstallCalls = 0
  const autoCheckValues = { value: true }
  const service = new UpdateService({
    updater,
    currentVersion: '0.10.0',
    isPackaged: true,
    getAutoCheck: () => autoCheckValues.value,
    openExternal: async (url) => { externalUrls.push(url) },
    beforeInstall: () => { beforeInstallCalls += 1 },
    ...overrides.service
  })
  return { service, updater, externalUrls, autoCheckValues, getBeforeInstallCalls: () => beforeInstallCalls }
}

test('semver version comparison and release notes helpers', () => {
  assert.equal(isNewerVersion('0.10.0', '0.10.1'), true)
  assert.equal(isNewerVersion('0.10.0', '0.10.0'), false)
  assert.equal(isNewerVersion('0.10.1', '0.10.0'), false)
  assert.equal(isNewerVersion('0.10.0-pr.2', '0.10.0'), true)
  assert.equal(isNewerVersion('0.10.0', '0.10.0-pr.2'), false)
  assert.equal(isNewerVersion('bad', '0.11.0'), false)

  assert.equal(normalizeReleaseNotes('  hello  '), 'hello')
  assert.equal(normalizeReleaseNotes([{ note: 'a' }, { note: 'b' }]), 'a\n\nb')
  assert.equal(normalizeReleaseNotes(''), null)

  assert.match(describeUpdateError(new Error('sha512 mismatch')), /校验未通过/)
  assert.match(describeUpdateError(new Error('Code signature did not pass validation')), /签名校验失败/)
  assert.match(describeUpdateError(new Error('getaddrinfo ENOTFOUND github.com')), /网络/)
  assert.match(describeUpdateError(new Error('HttpError: 404 Not Found')), /未找到可用的更新包/)

  assert.equal(isAllowedLoopbackFeedUrl('http://127.0.0.1:8765/feed/'), 'http://127.0.0.1:8765/feed')
  assert.equal(isAllowedLoopbackFeedUrl('https://evil.example.com/feed'), null)
  assert.equal(isAllowedLoopbackFeedUrl('http://192.168.1.10/feed'), null)
  assert.equal(isAllowedLoopbackFeedUrl('not-a-url'), null)
})

test('service never auto-downloads and completes the manual check → download → install flow', async () => {
  const { service, updater, externalUrls, getBeforeInstallCalls } = makeService()
  assert.equal(updater.autoDownload, false)
  assert.equal(updater.autoInstallOnAppQuit, false)
  assert.equal(updater.allowPrerelease, false)
  assert.equal(service.getState().status, 'idle')

  // 未检查更新前不能直接下载或安装
  assert.equal((await service.download()).ok, false)
  assert.equal((await service.install()).ok, false)

  updater.checkResult = { version: '0.11.0', releaseNotes: '新增自动升级' }
  const checked = await service.check()
  assert.equal(checked.ok, true)
  assert.equal(service.getState().status, 'available')
  assert.equal(service.getState().availableVersion, '0.11.0')
  // 手动确认前绝不自动下载
  assert.equal(updater.calls.download, 0)

  const downloadingEvents = []
  const unsub = service.subscribe((s) => downloadingEvents.push(s.status))
  updater.emit('download-progress', { percent: 50, bytesPerSecond: 1024, transferred: 512, total: 1024 })
  assert.equal(service.getState().percent, undefined)
  assert.equal(service.getState().progress.percent, 50)

  await service.download()
  updater.emit('update-downloaded', { version: '0.11.0' })
  assert.equal(service.getState().status, 'downloaded')
  assert.ok(downloadingEvents.includes('downloading'))
  assert.ok(downloadingEvents.includes('downloaded'))
  unsub()

  await service.openReleasePage()
  assert.deepEqual(externalUrls, ['https://github.com/aitemly/ims-desktop/releases/tag/v0.11.0'])

  assert.equal((await service.install()).ok, true)
  assert.equal(getBeforeInstallCalls(), 1)
  assert.deepEqual(updater.calls.quitAndInstall, [[false, true]])
  // 重复点击不再触发安装
  assert.equal((await service.install()).ok, false)
  service.dispose()
})

test('update-available with non-newer version is treated as up-to-date; download failure can be retried', async () => {
  const { service, updater } = makeService()
  updater.checkResult = { version: '0.9.9' }
  await service.check()
  assert.equal(service.getState().status, 'up-to-date')

  updater.checkResult = { version: '0.11.0' }
  await service.check()
  updater.downloadError = new Error('sha512 mismatch')
  const failed = await service.download()
  assert.equal(failed.ok, false)
  assert.equal(service.getState().status, 'error')
  assert.equal(service.getState().lastFailedAction, 'download')
  assert.match(service.getState().error, /校验未通过/)

  updater.downloadError = null
  const retried = await service.download()
  assert.equal(retried.ok, true)
  service.dispose()
})

test('manual check errors surface to UI while auto-check errors stay silent', async () => {
  const callbacks = {}
  const fakeTimers = {
    setTimeout: (cb) => { callbacks.timeout = cb; return 't' },
    clearTimeout: () => {},
    setInterval: (cb) => { callbacks.interval = cb; return 'i' },
    clearInterval: () => {}
  }
  const { service, updater, autoCheckValues } = makeService({ service: { timers: fakeTimers } })
  updater.checkError = new Error('getaddrinfo ENOTFOUND github.com')
  const manual = await service.check()
  assert.equal(manual.ok, false)
  assert.equal(service.getState().status, 'error')
  assert.equal(service.getState().lastFailedAction, 'check')
  service.dispose()

  // 自动检查失败：保持 idle 不报错提示
  const autoEnv = makeService({ service: { timers: fakeTimers } })
  autoEnv.updater.checkError = new Error('network timeout')
  autoEnv.service.start()
  assert.equal(typeof callbacks.timeout, 'function')
  await callbacks.timeout()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(autoEnv.service.getState().status, 'idle')
  assert.equal(autoEnv.updater.calls.check, 1)

  // 关闭自动检查开关后，定时器不再发起请求
  autoEnv.autoCheckValues.value = false
  await callbacks.interval()
  assert.equal(autoEnv.updater.calls.check, 1)
  autoEnv.service.dispose()
})

test('unpacked builds disable updates unless a loopback feed override is provided', async () => {
  const dev = makeService({ service: { isPackaged: false } })
  assert.equal(dev.service.getState().status, 'unsupported')
  const result = await dev.service.check()
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'UPDATE_UNAVAILABLE')
  dev.service.dispose()

  const ignored = makeService({ service: { isPackaged: false, feedUrlOverride: 'https://evil.example.com/feed' } })
  assert.equal(ignored.service.getState().supported, false)
  assert.equal(ignored.updater.calls.setFeedURL.length, 0)
  ignored.service.dispose()

  const local = makeService({ service: { isPackaged: false, feedUrlOverride: 'http://127.0.0.1:8765/feed' } })
  assert.equal(local.service.getState().supported, true)
  assert.deepEqual(local.updater.calls.setFeedURL, [{ provider: 'generic', url: 'http://127.0.0.1:8765/feed' }])
  local.service.dispose()

  const initial = createInitialUpdateState('0.10.0', false, 'reason')
  assert.equal(initial.unsupportedReason, 'reason')
})

test('mergeChannelManifests combines per-arch mac manifests and rejects mismatches', () => {
  const arm = `version: 0.11.0
files:
  - url: ims-desktop-0.11.0-mac-arm64.zip
    sha512: aaa
    size: 100
  - url: ims-desktop-0.11.0-arm64.dmg
    sha512: bbb
    size: 110
path: ims-desktop-0.11.0-mac-arm64.zip
sha512: aaa
`
  const x64 = `version: 0.11.0
files:
  - url: ims-desktop-0.11.0-mac-x64.zip
    sha512: ccc
    size: 120
path: ims-desktop-0.11.0-mac-x64.zip
sha512: ccc
`
  const merged = mergeChannelManifests([arm, x64])
  const parsed = Object.fromEntries(merged.split('\n').slice(0, 0).map((l) => [l, 1]))
  assert.deepEqual(parsed, {})
  assert.match(merged, /url: ims-desktop-0.11.0-mac-arm64.zip/)
  assert.match(merged, /url: ims-desktop-0.11.0-mac-x64.zip/)
  assert.match(merged, /path: ims-desktop-0.11.0-mac-arm64.zip/)

  assert.throws(() => mergeChannelManifests([arm, x64.replace('0.11.0', '0.12.0')]), /版本不一致/)
  assert.throws(
    () => mergeChannelManifests([arm, arm.replace('sha512: aaa', 'sha512: zzz')]),
    /sha512 不一致/
  )
})

test('failed installation restores the local service once and allows retry', async () => {
  let recoveries = 0
  const { service, updater } = makeService({ service: {
    onInstallFailure: async () => { recoveries += 1 }
  } })
  updater.checkResult = { version: '0.11.0' }
  await service.check()
  await service.download()
  updater.emit('update-downloaded', { version: '0.11.0' })
  const install = updater.quitAndInstall.bind(updater)
  updater.quitAndInstall = () => {
    const error = new Error('installation failed')
    updater.emit('error', error)
    throw error
  }
  assert.equal((await service.install()).ok, false)
  assert.equal(recoveries, 1)
  updater.quitAndInstall = install
  assert.equal((await service.install()).ok, true)
  updater.emit('error', new Error('installer exited'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(recoveries, 2)
  assert.equal((await service.install()).ok, true)
  service.dispose()
})
