/**
 * Task 10 产品实际装配入口桌面冒烟：不手工注册任何 Handler，直接启动 out/main/index.js 生产入口
 * （runDesktopApplication + 对应变体真实组合），通过真实窗口 Preload Bridge 验证全部关键 IPC 通道均已注册且行为符合变体预期。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { CdpClient, localUtilityChildren, delay, isPidAlive } from './lib/cdp-e2e-helpers.mjs'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const electronBinary = require('electron')

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

async function connectCdp(port, timeoutMs = 30000) {
  const start = Date.now()
  let iters = 0
  while (Date.now() - start < timeoutMs) {
    let client = null
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000), headers: { connection: 'close' } })
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) {
        client = new CdpClient(page.webSocketDebuggerUrl)
        await Promise.race([
          (async () => { await client.ready; await client.send('Runtime.enable') })(),
          new Promise((_, j) => setTimeout(() => j(new Error('cdp handshake timeout')), 3000))
        ])
        return client
      }
    } catch { if (client) client.close() }
    await delay(250)
  }
  throw new Error(`Timed out connecting production entry CDP on ${port}`)
}

async function launchEntryApp(fakeHome) {
  fs.mkdirSync(path.join(fakeHome, 'Library/Application Support'), { recursive: true })
  const port = await freePort()
  const child = spawn(electronBinary, [rootDir, `--remote-debugging-port=${port}`, '--no-first-run'], {
    cwd: rootDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: fakeHome,
      CFFIXED_USER_HOME: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
      XDG_DATA_HOME: path.join(fakeHome, '.local/share'),
      XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
      IMS_REMOTE_SESSION_PERSISTENCE: 'memory'
    }
  })
  const logs = []
  child.stdout.on('data', (b) => { logs.push(b.toString()); if (logs.length > 200) logs.shift() })
  child.stderr.on('data', (b) => { logs.push(b.toString()); if (logs.length > 200) logs.shift() })
  const exitPromise = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })))
  const cdp = await connectCdp(port, 30000).catch(async (e) => {
    try { child.kill('SIGKILL') } catch {}
    throw new Error(`${e.message} exitCode=${child.exitCode} signal=${child.signalCode} args=${JSON.stringify(child.spawnargs)}\nlogs: ${logs.join('')}`)
  })
  return {
    child, cdp, logs, exitPromise,
    async stop() {
      cdp.close()
      if (isPidAlive(child.pid)) {
        process.kill(child.pid, 'SIGTERM')
        const done = await Promise.race([exitPromise, delay(8000).then(() => null)])
        if (!done && isPidAlive(child.pid)) { try { child.kill('SIGKILL') } catch {} }
      }
      await delay(300)
    }
  }
}

async function callPage(cdp, expression) {
  const wrapped = `Promise.resolve(${expression}).then(v => ({ __ok: true, value: v }), e => ({ __ok: false, message: e && e.message || String(e), code: e && e.code || null }))`
  const res = await cdp.evaluate(wrapped)
  const text = JSON.stringify(res)
  assert.ok(!/No handler registered/i.test(text), `IPC handler missing in production entry! ${text}`)
  return res
}

function buildMode(modeArgs) {
  execFileSync('pnpm', ['exec', 'electron-vite', 'build', ...(modeArgs ? ['--mode', modeArgs] : [])], {
    cwd: rootDir, stdio: 'pipe', timeout: 180_000
  })
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t10-prod-smoke-'))
  const results = []
  try {
    const steps = [
      {
        name: 'standard',
        modeArgs: null,
        run: async (cdp, app) => {
          await new Promise((r) => setTimeout(r, 600))
          const st = await cdp.evaluate('window.dataSourceApi.getState()')
          assert.equal(st.active, 'local')
          assert.equal(st.availableSources.local, true)
          assert.equal(st.availableSources.remote, true, 'standard production entry injects remote backend by default')
          assert.equal(st.capabilities.undo, true)
          assert.equal(st.capabilities.importExcel, true)
          await new Promise((r) => setTimeout(r, 800))
          assert.equal(localUtilityChildren(app.child.pid).length, 1, 'standard production entry spawns supervised local utility child')

          // 关键业务、平台、迁移、传输 Handler 均通过真实生产入口注册且可达
          assert.ok((await callPage(cdp, 'window.authApi.getState()')).__ok)
          assert.equal((await callPage(cdp, 'window.settingsApi.get()')).value.ok, true)
          assert.equal((await callPage(cdp, 'window.remoteApi.getState()')).value.ok, true)
          assert.ok(typeof (await callPage(cdp, 'window.migrationApi.getState()')).value.phase === 'string')
          const migPre = await callPage(cdp, 'window.migrationApi.precheck()')
          assert.equal(migPre.value.ok, false, 'migration precheck handler responds structured result without remote login')

          const page0 = await callPage(cdp, `window.goodsApi.listPage({ page: 1, pageSize: 10 })`)
          assert.equal(page0.__ok, true, JSON.stringify(page0))
          const created = await callPage(cdp, `window.goodsApi.create({ articleNumber: 'SMOKE-STD-1', name: '生产入口冒烟货品', image: { kind: 'keep' }, unitPrice: 12.5, cartonSize: '50*40*30', capacity: 10, weight: 1, colors: [{ code: 'SMK-C1', colorHex: '#112233', stock: 4 }] })`)
          assert.equal(created.value.ok, true, JSON.stringify(created))
          const gid = created.value.goods.id
          const cid = created.value.goods.colors[0].id
          const stock = await callPage(cdp, `window.goodsApi.updateStock(${gid}, [{ id: ${cid}, stock: 19 }])`)
          assert.equal(stock.value.ok, true)
          const upd = await callPage(cdp, `(async () => { const g = (await window.goodsApi.list()).find(x => x.id === ${gid}); return window.goodsApi.update(${gid}, { ...g, name: '生产冒烟已修改', image: { kind: 'keep' }, colors: g.colors.map(c => ({ ...c, image: { kind: 'keep' } })) }) })()`)
          assert.equal(upd.value.ok, true)
          const exp = await callPage(cdp, `window.goodsTransferApi.prepareExport({ goodsIds: [${gid}], dimension: 'goods', format: 'xlsx', fields: ['articleNumber', 'name', 'stock'] })`)
          assert.equal(exp.value.ok, true, JSON.stringify(exp))
          assert.match(exp.value.value.html, /SMOKE-STD-1/)

          // 优雅退出与重启持久化（走真实 desktop-runner before-quit）
          const oldChildPid = app.child.pid
          await app.stop()
          const relaunch = await launchEntryApp(app.fakeHome)
          try {
            await new Promise((r) => setTimeout(r, 1500))
            const listed = await callPage(relaunch.cdp, 'window.goodsApi.list()')
            assert.equal(listed.__ok, true)
            assert.ok(listed.value.some((g) => g.articleNumber === 'SMOKE-STD-1' && g.colors[0].stock === 19), 'local goods persist across production restart')
            return { restartVerified: true, localChildSpawned: true }
          } finally {
            await relaunch.stop()
          }
          void oldChildPid
        }
      },
      {
        name: 'remote-only',
        modeArgs: 'remote-only',
        run: async (cdp, app) => {
          await new Promise((r) => setTimeout(r, 1000))
          const st = await cdp.evaluate('window.dataSourceApi.getState()')
          assert.equal(st.availableSources.local, false)
          assert.equal(st.availableSources.remote, true)
          assert.equal(localUtilityChildren(app.child.pid).length, 0, 'remote-only production entry never spawns local utility process')
          assert.ok((await callPage(cdp, 'window.settingsApi.get()')).value.ok)
          assert.ok((await callPage(cdp, 'window.authApi.getState()')).__ok)
          assert.equal((await callPage(cdp, 'window.remoteApi.getState()')).value.ok, true)
          assert.ok(typeof (await callPage(cdp, 'window.migrationApi.getState()')).value.phase === 'string')
          assert.equal((await callPage(cdp, 'window.migrationApi.precheck()')).value.code, 'LOCAL_DATA_UNAVAILABLE')
          const list = await callPage(cdp, 'window.goodsApi.list()')
          assert.equal(list.__ok, false, 'unauthenticated remote list rejects rather than reading local or missing handler')
          const prepEmpty = await callPage(cdp, `window.goodsTransferApi.prepareExport({ goodsIds: [999], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })`)
          assert.equal(prepEmpty.__ok, true, 'export handler registered (returns structured failure for missing goods)')
          return { localChildSpawned: false, remoteSourceAvailable: true }
        }
      },
      {
        name: 'dual-source',
        modeArgs: 'dual-source',
        run: async (cdp, app) => {
          await new Promise((r) => setTimeout(r, 1200))
          const st = await cdp.evaluate('window.dataSourceApi.getState()')
          assert.deepEqual(st.availableSources, { local: true, remote: true })
          assert.equal(localUtilityChildren(app.child.pid).length, 1)
          assert.ok((await callPage(cdp, 'window.goodsApi.listPage({ page: 1, pageSize: 5 })')).__ok)
          assert.equal((await callPage(cdp, 'window.migrationApi.precheck()')).value.ok !== undefined, true)
          return { bothBackendsRegistered: true }
        }
      },
      {
        name: 'no-source',
        modeArgs: 'no-source',
        run: async (cdp, app) => {
          await new Promise((r) => setTimeout(r, 1000))
          const st = await cdp.evaluate('window.dataSourceApi.getState()')
          assert.equal(st.active, null)
          assert.deepEqual(st.availableSources, { local: false, remote: false })
          assert.equal(localUtilityChildren(app.child.pid).length, 0)
          assert.equal((await callPage(cdp, 'window.settingsApi.get()')).value.ok, true)
          assert.equal((await callPage(cdp, 'window.migrationApi.precheck()')).value.ok, false)
          const list = await callPage(cdp, 'window.goodsApi.list()')
          assert.equal(list.__ok, false)
          assert.match(list.message, /尚未选择数据源|未选择/)
          return { unselectedStateExplicit: true }
        }
      }
    ]

    for (const step of steps) {
      console.log(`[production-smoke] building variant: ${step.name}...`)
      buildMode(step.modeArgs)
      const fakeHome = path.join(tempRoot, `home-${step.name}`)
      const app = await launchEntryApp(fakeHome)
      app.fakeHome = fakeHome
      try {
        await callPage(app.cdp, 'Promise.resolve(1)') // 确认 CDP 可用
        await app.cdp.evaluate(`new Promise((resolve) => { const t0 = Date.now(); const tick = () => { if (window.goodsApi && window.settingsApi && document.readyState !== 'loading') resolve(true); else if (Date.now() - t0 > 15000) resolve(false); else setTimeout(tick, 150) }; tick() })`)
        const summary = await step.run(app.cdp, app)
        results.push({ variant: step.name, ok: true, ...summary })
        console.log(`PASS production-entry smoke: ${step.name}`)
      } finally {
        await app.stop()
      }
    }

    console.log(`PRODUCTION_SMOKE_OK ${JSON.stringify(results)}`)
  } catch (error) {
    console.error('verify-production-smoke FAILED, temp kept at:', tempRoot)
    console.error(error)
    process.exitCode = 1
  } finally {
    // 无论成功失败都恢复仓库标准 out 产物并清理临时目录
    try { buildMode(null) } catch (e) { console.error('restore standard build failed:', e) }
    if (!process.exitCode) fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
