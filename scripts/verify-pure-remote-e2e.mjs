/**
 * Task 09 真实 ims-service + 物理缺包桌面包端到端验收（第 3、4、5 项证据）：
 * - 纯远端安装包（物理缺包 ASAR）连接真实 ims-service：配置、登录、列表、图片、创建、修改、库存、导出、注销、重启恢复、401 会话失效、删除；
 * - 旧用户持久化选中 local 却启动纯远端包 + 权限为 0o000 不可访问的旧货品库：保留选择并提示，显式切换后才进入远端；
 * - 无源安装包启动：active=null、无业务查询、迁移不可用、设置可用；
 * - 双源装配下同 ID 货品区分来源，断网/401/版本冲突均不落到本地；纯远端导出真实写入 XLSX 文件且内容来自选中源。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { deflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { startRealImsService } from '../tests/helpers/real-ims-service.mjs'
import {
  delay, waitUntil, isPidAlive, localUtilityChildren, findNamedPaths,
  spawnPackagedApp, createHarnessClient
} from './lib/cdp-e2e-helpers.mjs'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const electronBinary = require('electron')

const args = process.argv.slice(2)
const pkgResultIdx = args.indexOf('--package-result')

const stepResults = []
async function check(name, fn) {
  const t0 = Date.now()
  await fn()
  stepResults.push({ name, ok: true, ms: Date.now() - t0 })
  console.log(`PASS ${name}`)
}

function makePng() {
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1 } return (c ^ 0xffffffff) >>> 0 }
  const ch = (t, d) => { const tb = Buffer.from(t), l = Buffer.alloc(4), cr = Buffer.alloc(4); l.writeUInt32BE(d.length); cr.writeUInt32BE(crc32(Buffer.concat([tb, d]))); return Buffer.concat([l, tb, d, cr]) }
  const w = 16, h = 12, raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 40; raw[o + 1] = 120; raw[o + 2] = (x * 7 + y * 5) % 200 }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', ihdr), ch('IDAT', deflateSync(raw)), ch('IEND', Buffer.alloc(0))])
}
const PNG = makePng()
const PNG_B64 = PNG.toString('base64')
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

async function safeListInPage(cdp) {
  return cdp.evaluate(`window.goodsApi.list().then(v => ({ ok: true, count: Array.isArray(v) ? v.length : -1, items: v })).catch(e => ({ ok: false, message: e && e.message || String(e) }))`)
}

async function localFilesCheck(fakeHome, label) {
  const hits = findNamedPaths(fakeHome, ['ims-local.db', 'goods-images', 'migration-staging'])
  assert.deepEqual(hits, [], `${label}: must not create local business db/images/staging: ${hits.join(', ')}`)
}

async function readActiveSourceFromAppDb(fakeHome) {
  const files = findNamedPaths(fakeHome, ['ims-app.db'])
  assert.equal(files.length, 1, 'one ims-app.db under fake home')
  const db = new DatabaseSync(files[0], { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM app_metadata WHERE key = ?').get('active_data_source')
    return row ? row.value : null
  } finally { db.close() }
}

function makeRemoteLoginInput(username, password) {
  return { username, password }
}

async function main() {
  let pkgResult
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t09-e2e-'))
  let pkgWork = null
  if (pkgResultIdx >= 0 && fs.existsSync(args[pkgResultIdx + 1])) {
    pkgResult = JSON.parse(fs.readFileSync(args[pkgResultIdx + 1], 'utf8'))
  } else {
    pkgWork = path.join(tempRoot, 'pkg-work')
    execFileSync(process.execPath, [path.join(rootDir, 'scripts/verify-pure-remote-package.mjs'), '--work-dir', pkgWork], { cwd: rootDir, stdio: 'inherit' })
    pkgResult = JSON.parse(fs.readFileSync(path.join(pkgWork, 'result.json'), 'utf8'))
  }

  // 确保 harness 用到的主仓 out 子进程与渲染产物就绪
  if (!fs.existsSync(path.join(rootDir, 'out/main/local-service-child.js'))) {
    execFileSync('pnpm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' })
  }

  const realDefaultDb = path.join(os.homedir(), 'Library/Application Support/IMS Desktop/ims-local.db')
  const defaultMtimeBefore = fs.existsSync(realDefaultDb) ? fs.statSync(realDefaultDb).mtimeMs : null

  const server = await startRealImsService()
  const report = { serverUrl: server.url }
  console.log('Real ims-service running at', server.url)
  const appBinPure = pkgResult.pureRemote.executable
  const appBinNoSource = pkgResult.noSource.executable

  try {
    // ================= 1. 纯远端安装包连接真实 ims-service 全链路 =================
    const fakeHome1 = path.join(tempRoot, 'home-fresh-pure')
    let app = await spawnPackagedApp(appBinPure, fakeHome1)
    let cdp = await app.connectCdp()
    let createdId = null
    try {
      await check('pure-remote ASAR boots with remote active, local unavailable, zero local utility processes', async () => {
        await waitUntil(() => cdp.evaluate(`typeof window.goodsApi !== 'undefined' && typeof window.remoteApi !== 'undefined'`), 20000, 'bridges ready')
        const st = await cdp.evaluate('window.dataSourceApi.getState()')
        assert.equal(st.active, 'remote')
        assert.deepEqual(st.availableSources, { local: false, remote: true })
        assert.deepEqual(localUtilityChildren(app.pid), [], 'pure-remote package must never spawn local utility process')
        await localFilesCheck(fakeHome1, 'fresh boot')
      })

      await check('pure-remote real ims-service: configure, login, list, create with image, image protocol, update, stock, export preview', async () => {
        const cfg = await cdp.evaluate(`window.remoteApi.configure({ serviceUrl: ${JSON.stringify(server.url)}, username: ${JSON.stringify(server.username)} })`)
        assert.equal(cfg.ok, true, JSON.stringify(cfg))
        const login = await cdp.evaluate(`window.remoteApi.login(${JSON.stringify({ username: server.username, password: server.password })})`)
        assert.equal(login.ok, true, JSON.stringify(login))
        assert.equal(login.value.status, 'authenticated')

        const initial = await safeListInPage(cdp)
        assert.equal(initial.ok, true)
        assert.equal(initial.count, 0, 'initial remote catalog is empty on fresh real server')

        const created = await cdp.evaluate(`(async () => {
          const raw = Uint8Array.from(atob('${PNG_B64}'), c => c.charCodeAt(0))
          const r = await window.goodsApi.create({
            articleNumber: 'PR-REMOTE-1', name: '纯远端初始名称', image: { kind: 'replace', extension: 'png', data: raw },
            unitPrice: 33.5, cartonSize: '50*40*30', capacity: 40, weight: 1.5,
            colors: [{ code: 'PR-REMOTE-C1', colorName: '蓝', colorHex: '#0055AA', stock: 6 }]
          })
          return r
        })()`)
        assert.equal(created.ok, true, JSON.stringify(created))
        createdId = created.goods.id
        assert.ok(created.goods.imageUrl.startsWith('ims-image://remote/'), `remote imageUrl expected: ${created.goods.imageUrl}`)

        // HTTP 直查真实 ims-service 核对创建确实在远端数据库
        const adminToken = await server.httpToken()
        const remoteList = await server.apiRequest(adminToken, 'GET', '/api/v1/goods?page=1&pageSize=50')
        assert.equal(remoteList.status, 200)
        assert.equal(remoteList.body.value.total, 1, 'real ims-service holds the created row')

        const imgLoad = await cdp.evaluate(`new Promise((resolve) => {
          const img = new Image()
          img.onload = () => resolve({ ok: true, w: img.naturalWidth, h: img.naturalHeight })
          img.onerror = () => resolve({ ok: false })
          img.src = ${JSON.stringify(created.goods.imageUrl)}
        })`)
        assert.deepEqual(imgLoad, { ok: true, w: 16, h: 12 }, 'remote image loaded via session-authenticated ims-image protocol')

        const updated = await cdp.evaluate(`(async () => {
          const g = (await window.goodsApi.list()).find(x => x.articleNumber === 'PR-REMOTE-1')
          return window.goodsApi.update(${createdId}, { ...g, name: '纯远端已改名', image: { kind: 'keep' }, colors: g.colors.map(c => ({ ...c, image: { kind: 'keep' } })) })
        })()`)
        assert.equal(updated.ok, true, JSON.stringify(updated))
        assert.equal(updated.goods.name, '纯远端已改名')

        const stockRes = await cdp.evaluate(`window.goodsApi.updateStock(${createdId}, [{ id: ${created.goods.colors[0].id}, stock: 42 }])`)
        assert.equal(stockRes.ok, true, JSON.stringify(stockRes))

        const afterHttp = await server.apiRequest(adminToken, 'GET', '/api/v1/goods?page=1&pageSize=50')
        const serverItem = afterHttp.body.value.items.find((x) => x.articleNumber === 'PR-REMOTE-1')
        assert.equal(serverItem.name, '纯远端已改名')
        assert.equal(serverItem.colors[0].stock, 42)

        const exp = await cdp.evaluate(`window.goodsTransferApi.prepareExport({ goodsIds: [${createdId}], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'name', 'code', 'stock'] })`)
        assert.equal(exp.ok, true, JSON.stringify(exp))
        assert.match(exp.value.html, /PR-REMOTE-1/)
        assert.match(exp.value.html, /纯远端已改名/)
        assert.equal(exp.value.goodsCount, 1)
        await localFilesCheck(fakeHome1, 'after remote CRUD & export')
        assert.deepEqual(localUtilityChildren(app.pid), [], 'still zero local utility processes after CRUD')
      })

      await check('pure-remote restart recovery (persisted source/config/session or explicit re-login), logout and 401 session invalidation never fall back to local', async () => {
        await app.stopGracefully()
        cdp.close()
        await localFilesCheck(fakeHome1, 'after graceful quit before restart')

        app = await spawnPackagedApp(appBinPure, fakeHome1)
        cdp = await app.connectCdp()
        await waitUntil(() => cdp.evaluate(`typeof window.goodsApi !== 'undefined'`), 20000, 'bridges after restart')
        const stAfterRestart = await cdp.evaluate('window.dataSourceApi.getState()')
        assert.equal(stAfterRestart.active, 'remote', 'persisted active remote preserved across restart')
        const rs = await cdp.evaluate('window.remoteApi.getState()')
        assert.equal(rs.ok, true)
        assert.equal(rs.value.serviceUrl, server.url, 'remote serviceUrl config persisted across restart')
        report.restartSessionPersistence = rs.value.sessionPersistence
        assert.ok(['memory-only', 'none'].includes(rs.value.sessionPersistence), `expected memory-only or none before re-login, got ${rs.value.sessionPersistence}`)
        report.restartInitialStatus = rs.value.status

        let postList = await safeListInPage(cdp)
        if (!postList.ok) {
          // 会话未自动恢复时检查状态后显式重登（真实 ims-service 行为，绝不自动切到本地）
          await cdp.evaluate('window.remoteApi.check()').catch(() => null)
          postList = await safeListInPage(cdp)
        }
        if (!postList.ok) {
          const reLogin = await cdp.evaluate(`window.remoteApi.login(${JSON.stringify({ username: server.username, password: server.password })})`)
          assert.equal(reLogin.ok, true)
          const memState = await cdp.evaluate('window.remoteApi.getState()')
          assert.equal(memState.value.sessionPersistence, 'memory-only', 'after login memory policy never persists session to disk')
          assert.equal(fs.existsSync(path.join(fakeHome1, 'Library/Application Support/IMS Desktop/remote-session.enc')), false, 'memory policy never writes encrypted session file')
          postList = await safeListInPage(cdp)
        }
        assert.equal(postList.ok, true, 'remote list works after restart recovery')
        assert.ok(postList.items.some((x) => x.articleNumber === 'PR-REMOTE-1' && x.colors[0].stock === 42))
        report.recoveredWithoutExplicitRelogin = report.restartInitialStatus === 'authenticated'

        // 注销远端会话 → 远端读取失败且不切换本地
        const logout = await cdp.evaluate('window.remoteApi.logout()')
        assert.equal(logout.ok, true)
        const afterLogoutList = await safeListInPage(cdp)
        assert.equal(afterLogoutList.ok, false, 'list must fail after remote logout rather than reading local')
        assert.equal((await cdp.evaluate('window.dataSourceApi.getState()')).active, 'remote')

        // 重新登录后由服务端删除 token 制造真实 401 会话失效
        const relogin2 = await cdp.evaluate(`window.remoteApi.login(${JSON.stringify({ username: server.username, password: server.password })})`)
        assert.equal(relogin2.ok, true)
        const inv = await server.invalidateTokensInDatabase()
        report.tokenInvalidationTables = inv.deletedFrom
        assert.ok(inv.deletedFrom.length > 0, 'token table cleaned to trigger real server 401')
        const listDuring401 = await safeListInPage(cdp)
        assert.equal(listDuring401.ok, false, '401 request rejected without returning local data')
        const remoteState401 = await waitUntil(async () => {
          const r = await cdp.evaluate('window.remoteApi.getState()')
          return r.ok && r.value.status === 'unauthenticated' ? r.value : null
        }, 15000, 'remote status transitions to unauthenticated on real server 401')
        assert.equal(remoteState401.status, 'unauthenticated')
        assert.equal((await cdp.evaluate('window.dataSourceApi.getState()')).active, 'remote', '401 keeps remote active, never falls back to local')

        // 重新登录后删除远端货品，HTTP 直查确认远端已删除
        const relogin3 = await cdp.evaluate(`window.remoteApi.login(${JSON.stringify({ username: server.username, password: server.password })})`)
        assert.equal(relogin3.ok, true, JSON.stringify(relogin3))
        await cdp.evaluate('window.goodsApi.list()')
        const removed = await cdp.evaluate(`window.goodsApi.remove(${createdId}).then(() => ({ ok: true }), e => ({ ok: false, message: e.message }))`)
        assert.equal(removed.ok, true, JSON.stringify(removed))
        const freshToken = await server.httpToken()
        const finalRemoteList = await server.apiRequest(freshToken, 'GET', '/api/v1/goods?page=1&pageSize=50')
        assert.equal(finalRemoteList.body.value.items.filter((x) => x.articleNumber === 'PR-REMOTE-1').length, 0, 'deletion persisted on real ims-service')

        await localFilesCheck(fakeHome1, 'after full pure-remote session lifecycle')
      })
    } finally {
      cdp.close()
      await app.stopGracefully()
    }
    await check('pure-remote session never created ims-local.db / goods-images / migration-staging and never spawned local child', async () => {
      await localFilesCheck(fakeHome1, 'final pure-remote userData walk')
    })

    // ================= 2. 旧用户持久化选中本地 + 不可访问旧货品库（0o000） =================
    const fakeHome2 = path.join(tempRoot, 'home-saved-local')
    await check('persisted local choice in pure-remote package is preserved with explicit gate; 0o000 unreadable local DB never opened or touched', async () => {
      const seedApp = await spawnPackagedApp(appBinPure, fakeHome2)
      try {
        const seedCdp = await seedApp.connectCdp()
        await waitUntil(() => seedCdp.evaluate(`typeof window.dataSourceApi !== 'undefined'`), 20000, 'seed bridges')
        seedCdp.close()
      } finally {
        await seedApp.stopGracefully()
      }

      const appDbPath = findNamedPaths(fakeHome2, ['ims-app.db'])[0]
      const db = new DatabaseSync(appDbPath)
      db.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('active_data_source', 'local')
      db.close()

      const userDataDir = path.dirname(appDbPath)
      const sentinelDb = path.join(userDataDir, 'ims-local.db')
      fs.writeFileSync(sentinelDb, Buffer.from('sentinel-inaccessible-business-db-' + crypto.randomBytes(16).toString('hex')))
      const sentinelHash = sha256(fs.readFileSync(sentinelDb))
      fs.chmodSync(sentinelDb, 0o000)

      const savedApp = await spawnPackagedApp(appBinPure, fakeHome2)
      try {
        const savedCdp = await savedApp.connectCdp()
        await waitUntil(() => savedCdp.evaluate(`typeof window.dataSourceApi !== 'undefined'`), 20000, 'saved selection bridges')
        await waitUntil(() => savedCdp.evaluate(`document.getElementById('datasource-gate-title')?.textContent === '已选择的数据源不可用'`), 15000, 'saved selection unavailable gate shown')

        const state1 = await savedCdp.evaluate('window.dataSourceApi.getState()')
        assert.equal(state1.active, 'local', 'persisted local choice preserved (not rewritten)')
        assert.equal(state1.availableSources.local, false)
        const gateText = await savedCdp.evaluate(`document.querySelector('.auth-card').textContent`)
        assert.match(gateText, /已选择本地数据源/)
        assert.match(gateText, /系统保持原选择，不会自动切换到其他数据源/)
        await delay(400)
        assert.equal(await readActiveSourceFromAppDb(fakeHome2), 'local', 'persisted active_data_source still local after gate display')
        assert.deepEqual(localUtilityChildren(savedApp.pid), [], 'pure remote never spawns local child even for saved local selection')

        // 在门禁页通过真实 API 配置登录远端，再点击界面显式按钮“切换到远端数据”
        const cfg = await savedCdp.evaluate(`window.remoteApi.configure({ serviceUrl: ${JSON.stringify(server.url)}, username: ${JSON.stringify(server.username)} })`)
        assert.equal(cfg.ok, true)
        const login = await savedCdp.evaluate(`window.remoteApi.login(${JSON.stringify({ username: server.username, password: server.password })})`)
        assert.equal(login.ok, true, JSON.stringify(login))
        await savedCdp.evaluate(`(() => { const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '切换到远端数据'); btn.click(); return true })()`)
        await waitUntil(async () => (await savedCdp.evaluate('window.dataSourceApi.getState()')).active === 'remote', 10000, 'explicit switch to remote succeeded')
        assert.equal(await readActiveSourceFromAppDb(fakeHome2), 'remote', 'explicit switch persisted remote choice')

        assert.equal(fs.statSync(sentinelDb).mode & 0o777, 0, 'saved local DB permissions still 0o000 (app never chmodded it)')
        fs.chmodSync(sentinelDb, 0o644)
        assert.equal(sha256(fs.readFileSync(sentinelDb)), sentinelHash, 'unreadable saved local DB bytes completely unchanged')
        assert.equal(fs.existsSync(path.join(userDataDir, 'goods-images')), false)
        assert.equal(fs.existsSync(path.join(userDataDir, 'migration-staging')), false)
        assert.equal(isPidAlive(savedApp.pid), true)
        savedCdp.close()
      } finally {
        await savedApp.stopGracefully()
      }
      fs.chmodSync(sentinelDb, 0o644)
    })

    // ================= 3. 无源安装包验收 =================
    await check('no-source ASAR boots with active=null, explicit unselected gate, no business queries, migration unavailable and settings usable', async () => {
      const fakeHome3 = path.join(tempRoot, 'home-no-source')
      const nsApp = await spawnPackagedApp(appBinNoSource, fakeHome3)
      try {
        const cdp = await nsApp.connectCdp()
        await waitUntil(() => cdp.evaluate(`typeof window.dataSourceApi !== 'undefined'`), 20000, 'no-source bridges')
        await waitUntil(() => cdp.evaluate(`document.getElementById('datasource-gate-title')?.textContent === '尚未配置可用的数据源'`), 15000, 'no-source gate title')
        const st = await cdp.evaluate('window.dataSourceApi.getState()')
        assert.equal(st.active, null)
        assert.deepEqual(st.availableSources, { local: false, remote: false })
        const listRes = await safeListInPage(cdp)
        assert.equal(listRes.ok, false, 'business list rejects in no-source state')
        const migPre = await cdp.evaluate(`window.migrationApi.precheck().then(v => v, e => ({ ok: false, code: 'ERR', message: e.message }))`)
        assert.equal(migPre.ok, false)
        const settings = await cdp.evaluate('window.settingsApi.get()')
        assert.equal(settings.ok, true, 'settings remain usable in no-source package')
        assert.deepEqual(localUtilityChildren(nsApp.pid), [])
        await localFilesCheck(fakeHome3, 'no-source package')
      } finally {
        await nsApp.stopGracefully()
      }
    })

    // ================= 4. 双源同 ID 与断网/401/版本冲突不落到本地 + 纯远端导出真实 XLSX 落盘 =================
    await check('pure-remote composition exports real XLSX file through IPC from selected remote source (stubbed save dialog)', async () => {
      const h = createHarnessClient(electronBinary, rootDir)
      const userData = path.join(tempRoot, 'pure-comp-export-ud')
      try {
        await h.send('ping')
        await h.send('boot', { kind: 'pure-remote-comp', userDataDir: userData })
        const cfg = await h.send('remote', { method: 'configure', args: [{ serviceUrl: server.url, username: server.username }] })
        assert.equal(cfg.ok, true)
        const login = await h.send('remote', { method: 'login', args: [makeRemoteLoginInput(server.username, server.password)] })
        assert.equal(login.ok, true)
        // 放一个同名不同内容的本地旧文件诱饵（纯远端组合从不读它）
        const localBait = path.join(userData, 'ims-local.db')
        fs.writeFileSync(localBait, Buffer.from('local-bait-not-read'))
        const created = await h.send('manager', { method: 'create', args: [{ articleNumber: 'EXPORT-REMOTE-ONLY', name: '远端导出专供', unitPrice: 66, cartonSize: '50*40*30', capacity: 10, weight: 1, image: { kind: 'keep' }, colors: [{ code: 'ER-C1', colorHex: '#0044AA', stock: 3 }] }] })
        assert.equal(created.ok, true, JSON.stringify(created))
        const savePath = path.join(tempRoot, 'remote-export-proof.xlsx')
        const saved = await h.send('exportSave', { request: { goodsIds: [created.goods.id], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'name', 'code', 'stock'] }, savePath })
        assert.equal(saved.ok, true, JSON.stringify(saved))
        assert.ok(fs.existsSync(savePath) && fs.statSync(savePath).size > 1000, 'real XLSX file saved via transfer IPC')

        const ExcelJS = require('exceljs')
        const wb = new ExcelJS.Workbook()
        await wb.xlsx.readFile(savePath)
        const ws = wb.worksheets[0]
        let allText = ''
        ws.eachRow((row) => { allText += JSON.stringify(row.values) + '\n' })
        assert.match(allText, /EXPORT-REMOTE-ONLY/)
        assert.match(allText, /远端导出专供/)
        assert.equal(fs.readFileSync(localBait, 'utf8'), 'local-bait-not-read', 'local bait file untouched')

        const status = await h.send('statusInfo')
        assert.equal(status.capabilities?.undo ?? status.state.capabilities.undo, true, 'pure remote undo capability enabled')
        assert.equal(status.state.capabilities.importExcel, true, 'pure remote import capability enabled')

        const beforeUndo = (await h.send('manager', { method: 'list', args: [] })).find((item) => item.articleNumber === 'EXPORT-REMOTE-ONLY')
        const stockUpdated = await h.send('manager', {
          method: 'updateStock', args: [beforeUndo.id, [{ id: beforeUndo.colors[0].id, stock: 19 }]]
        })
        assert.equal(stockUpdated.ok, true, JSON.stringify(stockUpdated))
        const undone = await h.send('manager', { method: 'undo', args: [] })
        assert.equal(undone.ok, true, JSON.stringify(undone))
        const afterUndo = (await h.send('manager', { method: 'list', args: [] })).find((item) => item.articleNumber === 'EXPORT-REMOTE-ONLY')
        assert.equal(afterUndo.stock, 3, 'pure remote stock undo restores prior stock')

        const { IMPORT_WRITABLE_FIELDS } = await import(`${pathToFileURL(path.join(rootDir, 'packages/contracts/src/goods-transfer.ts')).href}`)
        const importWb = new ExcelJS.Workbook()
        const importSheet = importWb.addWorksheet('货品数据')
        importSheet.getRow(1).values = IMPORT_WRITABLE_FIELDS.map((field) => field.label)
        importSheet.addRow(IMPORT_WRITABLE_FIELDS.map((field) => ({ articleNumber: 'PURE-IMPORT', code: 'PI-1', colorHex: '#112233', colorStock: 4 })[field.key] ?? null))
        importSheet.addRow(IMPORT_WRITABLE_FIELDS.map((field) => ({ articleNumber: 'PURE-IMPORT', code: 'PI-2', colorHex: '#445566', colorStock: 5 })[field.key] ?? null))
        const importBytes = Array.from(new Uint8Array(await importWb.xlsx.writeBuffer()))
        const preview = await h.send('manager', { method: 'previewImport', args: [importBytes] })
        assert.equal(preview.preview.issues.length, 0, JSON.stringify(preview.preview.issues))
        const confirmedImport = await h.send('manager', { method: 'confirmImport', args: [preview.previewHandle] })
        assert.equal(confirmedImport.createdGoodsCount, 1, JSON.stringify(confirmedImport))
        const afterImport = (await h.send('manager', { method: 'list', args: [] })).find((item) => item.articleNumber === 'PURE-IMPORT')
        assert.ok(afterImport && afterImport.colors.length === 2, 'pure remote Excel import writes through remote service only')
        assert.equal(fs.readFileSync(localBait, 'utf8'), 'local-bait-not-read', 'local bait still untouched after undo and import')
      } finally {
        await h.close()
      }
    })

    await check('dual-source same-ID data and network outage / 401 / version conflict never fall back to or write local DB', async () => {
      const adminToken = await server.httpToken()
      const createRemote = await server.apiRequest(adminToken, 'POST', '/api/v1/goods', {
        articleNumber: 'SAME-ID-REMOTE', name: '远端同ID真身', unitPrice: '20', cartonSize: '', capacity: 0, weight: '0.2',
        image: { kind: 'keep' },
        colors: [{ code: 'SAME-REMOTE-C', colorName: '白', colorHex: '#FFFFFF', stock: 9, unitPrice: '20', weight: '0.2' }]
      })
      assert.equal(createRemote.status, 201, JSON.stringify(createRemote.body))
      const rawRemoteId = createRemote.body.value.goods?.id ?? createRemote.body.value.id
      const remoteId = Number(rawRemoteId)
      assert.ok(Number.isInteger(remoteId) && remoteId > 0, `remote id: ${remoteId}`)

      // 在纯 Node 预置本地业务库，手工塞入同一 id 但不同货号/库存的本地行（随后关闭供子进程单写）
      const dualUserData = path.join(tempRoot, 'dual-userdata')
      fs.mkdirSync(dualUserData, { recursive: true })
      const { createLocalService } = await import('@ims/local-service')
      const seedLocal = createLocalService({ dataDir: dualUserData })
      seedLocal.initialize()
      seedLocal.database.prepare(
        "INSERT INTO goods (id, name, article_number, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at) VALUES (?, '本地同ID诱饵', 'SAME-ID-LOCAL', 999, '', 0, 1, 0, '2026-01-01', '2026-01-01')"
      ).run(remoteId)
      seedLocal.database.prepare("INSERT INTO goods_colors (goods_id, code, color_name, color_hex, stock, sort_order) VALUES (?, 'SAME-LOCAL-C', '红', '#FF0000', 77, 0)").run(remoteId)
      seedLocal.close()

      const localDbPath = path.join(dualUserData, 'ims-local.db')
      const localSnapshot = () => {
        const db = new DatabaseSync(localDbPath, { readOnly: true })
        try {
          return JSON.stringify({
            goods: db.prepare('SELECT * FROM goods ORDER BY id').all().map((r) => ({ ...r })),
            colors: db.prepare('SELECT * FROM goods_colors ORDER BY id').all().map((r) => ({ ...r }))
          })
        } finally { db.close() }
      }
      const localBefore = localSnapshot()

      const h = createHarnessClient(electronBinary, rootDir)
      let dualStage = 'init'
      try {
        await h.send('ping')
        const bootRes = await h.send('boot', { kind: 'dual-source', userDataDir: dualUserData })
        const dualLocalChildPid = bootRes.localPid
        assert.ok(dualLocalChildPid && isPidAlive(dualLocalChildPid), 'dual-source spawned real local utility child')
        dualStage = 'remote-configure'
        await h.send('remote', { method: 'configure', args: [{ serviceUrl: server.url, username: server.username }] })
        dualStage = 'remote-login'
        const login = await h.send('remote', { method: 'login', args: [makeRemoteLoginInput(server.username, server.password)] })
        assert.equal(login.ok, true, JSON.stringify(login))
        dualStage = 'switch-remote'
        await h.send('manager', { method: 'switchSource', args: ['remote'] })
        dualStage = 'first-list-remote'

        dualStage = 'first-list-remote-inner'
        const onRemote = await h.send('manager', { method: 'list', args: [] })
        const sameIdOnRemote = onRemote.filter((g) => g.id === remoteId)
        assert.equal(sameIdOnRemote.length, 1)
        assert.equal(sameIdOnRemote[0].articleNumber, 'SAME-ID-REMOTE', 'same numeric id resolves to REMOTE record when remote selected')
        assert.equal(onRemote.some((g) => g.articleNumber === 'SAME-ID-LOCAL'), false)

        const tryList = () => h.send('manager', { method: 'list', args: [] }).then(
          (v) => ({ rejected: false, value: v }),
          (e) => ({ rejected: true, code: e.code, message: e.message })
        )

        dualStage = 'outage-test'
        // A. 断网（直接停止真实 ims-service 进程）
        await server.stopProcess('SIGKILL')
        const duringOutage = await tryList()
        assert.equal(duringOutage.rejected, true, 'network outage rejects remote list instead of returning local data')
        const stOutage = await h.send('statusInfo')
        assert.equal(stOutage.state.active, 'remote')
        assert.equal(localSnapshot(), localBefore, 'local DB bytes/rows unchanged during network outage')
        await server.startProcess()

        dualStage = '401-test'
        // B. 401 会话失效
        await server.invalidateTokensInDatabase()
        const during401 = await tryList()
        assert.equal(during401.rejected, true, '401 rejects remote list instead of falling back to local')
        const st401 = await h.send('statusInfo')
        assert.equal(st401.state.active, 'remote', 'active stays remote on 401')
        assert.equal(localSnapshot(), localBefore, 'local DB unchanged on 401')
        // 401 已使会话失效，重新登录再继续
        await h.send('remote', { method: 'login', args: [makeRemoteLoginInput(server.username, server.password)] })

        dualStage = 'version-conflict'
        // C. 版本冲突：先用 manager.list 缓存当前 ETag/version，再从外部 HTTP 更新远端版本，再用旧快照调 manager.update
        const freshRemoteList = await h.send('manager', { method: 'list', args: [] })
        const staleSnapshot = freshRemoteList.find((g) => g.articleNumber === 'SAME-ID-REMOTE')
        assert.ok(staleSnapshot)
        const httpTok = await server.httpToken()
        const detail = await server.apiRequest(httpTok, 'GET', `/api/v1/goods/${remoteId}`)
        const dto = detail.body.value?.goods ?? detail.body.value
        assert.ok(dto && dto.name, `server item DTO: ${JSON.stringify(detail.body).slice(0, 200)}`)
        const externalName = '外部并发修改名称-不应被覆盖'
        const putBody = {
          articleNumber: dto.articleNumber, name: externalName,
          unitPrice: String(dto.unitPrice ?? '20'), cartonSize: dto.cartonSize ?? '', capacity: dto.capacity ?? 0, weight: String(dto.weight ?? '0.2'),
          image: { kind: 'keep' },
          colors: (dto.colors || []).map((c) => ({ id: c.id, code: c.code, colorName: c.colorName, colorHex: c.colorHex, stock: c.stock, unitPrice: String(c.unitPrice ?? '20'), weight: String(c.weight ?? '0.2'), image: { kind: 'keep' } }))
        }
        const etagValue = detail.etag || (dto.version !== undefined ? `"${dto.version}"` : null)
        assert.ok(etagValue, `ETag found for external update: ${JSON.stringify(detail)}`)
        const externalPut = await server.apiRequest(httpTok, 'PUT', `/api/v1/goods/${remoteId}`, putBody, { 'if-match': etagValue })
        assert.equal(externalPut.status, 200, JSON.stringify(externalPut.body).slice(0, 200))

        const conflictRes = await h.send('manager', {
          method: 'update',
          args: [remoteId, { ...staleSnapshot, name: '过期版本覆盖尝试', image: { kind: 'keep' }, colors: staleSnapshot.colors.map((c) => ({ ...c, image: { kind: 'keep' } })) }]
        })
        assert.equal(conflictRes.ok, false, `stale version update must fail with conflict, got: ${JSON.stringify(conflictRes)}`)
        const verifyServer = await server.apiRequest(httpTok, 'GET', `/api/v1/goods/${remoteId}`)
        const verifyDto = verifyServer.body.value?.goods ?? verifyServer.body.value
        assert.equal(verifyDto.name, externalName, 'server keeps external concurrent update (stale write not applied)')
        assert.equal(localSnapshot(), localBefore, 'local DB completely unchanged after version conflict')
        assert.equal((await h.send('statusInfo')).state.active, 'remote')

        // 显式切回本地可看到同 id 的另一条本地记录（证明来源隔离且两源均正常工作）
        dualStage = 'switch-back-local'
        await h.send('manager', { method: 'switchSource', args: ['local'] })
        const onLocal = await h.send('manager', { method: 'list', args: [] })
        const sameIdOnLocal = onLocal.filter((g) => g.id === remoteId)
        assert.equal(sameIdOnLocal.length, 1)
        assert.equal(sameIdOnLocal[0].articleNumber, 'SAME-ID-LOCAL', 'same numeric id resolves to LOCAL record after explicit switch to local')

        await h.close()
        assert.equal(isPidAlive(dualLocalChildPid), false, 'dual-source local utility child exited cleanly with harness close')
      } catch (dualErr) {
        console.error('DUAL_FAIL_STAGE', dualStage, 'INFO', JSON.stringify(await h.send('statusInfo').catch(() => null)), 'stderrTail=', h.getStderr().slice(-800))
        throw dualErr
      } finally {
        await h.close()
      }
    })

    if (defaultMtimeBefore !== null) {
      assert.equal(fs.statSync(realDefaultDb).mtimeMs, defaultMtimeBefore, 'real user default ims-local.db mtime untouched throughout all tests')
    }

    console.log(`PURE_REMOTE_E2E_OK ${JSON.stringify({ passed: stepResults.length, steps: stepResults.map((s) => s.name) })}`)
  } catch (error) {
    console.error('verify-pure-remote-e2e FAILED. Temp artifacts kept at:', tempRoot)
    console.error('Pure remote pkg work:', pkgWork)
    console.error(error)
    throw error
  } finally {
    await server.cleanup().catch((e) => console.error('server cleanup error:', e))
    if (!process.exitCode) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      if (pkgWork) fs.rmSync(pkgWork, { recursive: true, force: true })
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
