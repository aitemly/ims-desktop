import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const serviceDirectory = process.env.IMS_SERVICE_DIR || path.resolve(repoRoot, '../ims-service')
const binary = path.join(serviceDirectory, 'target/debug/ims-service')
const container = process.env.IMS_POSTGRES_CONTAINER ?? 'ims-infra-postgres'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/up`)
      if (res.ok) return
    } catch { /* starting */ }
    await sleep(150)
  }
  throw new Error(`ims-service did not become ready at ${url}`)
}

/**
 * 在临时 PostgreSQL 库与临时目录上启动真实 Rust ims-service（不触碰用户默认数据库）。
 * 支持同端口停止/重启以模拟断网，支持直接操作 Postgres 失效 token 模拟 401。
 */
export async function startRealImsService() {
  if (!fs.existsSync(binary)) throw new Error(`ims-service binary missing: ${binary}`)
  execFileSync('cargo', ['build'], { cwd: serviceDirectory, stdio: 'pipe' })

  const suffix = `${process.pid}_${Date.now().toString(36)}`
  const databaseName = `ims_t09_${suffix}`.replace(/[^a-zA-Z0-9_]/g, '_')
  const postgresUrl = `postgres://ims:ims-local-dev@127.0.0.1:55432/${databaseName}`
  const username = 't09-admin'
  const password = 'T09-' + randomBytes(6).toString('hex') + '-Pwd'
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t09-real-svc-'))

  execFileSync('docker', ['exec', container, 'createdb', '-U', 'ims', databaseName], { stdio: 'pipe' })

  const appKey = `base64:${randomBytes(32).toString('base64')}`
  const baseEnv = {
    ...process.env,
    APP_NAME: 'IMS Task09 Test',
    APP_ENV: 'local',
    APP_DEBUG: 'false',
    APP_KEY: appKey,
    DATABASE_URL: postgresUrl,
    IMS_INITIAL_USERNAME: username,
    IMS_INITIAL_PASSWORD: password,
    FILESYSTEM_DISK: 'local'
  }

  execFileSync(binary, ['migrate', '--force'], { cwd: workDir, env: baseEnv, stdio: 'pipe' })
  execFileSync(binary, ['ims:user:create'], { cwd: workDir, env: baseEnv, stdio: 'pipe' })

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const serverEnv = { ...baseEnv, APP_URL: url, SERVER_PORT: String(port), SERVER_HOST: '127.0.0.1' }

  let child = null
  let running = false
  let logs = ''
  const collect = (chunk) => { logs = (logs + chunk.toString()).slice(-20000) }

  async function startProcess() {
    if (running && child) return
    child = spawn(binary, [], { cwd: workDir, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    running = true
    child.once('exit', () => { running = false })
    child.once('error', () => { running = false })
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    await waitForHttp(url)
  }

  async function stopProcess(signal = 'SIGKILL') {
    const target = child
    if (!target || !running) { running = false; return }
    const exited = new Promise((resolve) => target.once('exit', () => { running = false; resolve() }))
    target.kill(signal)
    await Promise.race([exited, sleep(8000).then(() => { try { target.kill('SIGKILL') } catch {} })])
    await exited
  }

  await startProcess()

  async function httpToken() {
    const res = await fetch(`${url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`)
    const body = await res.json()
    return body.value.token
  }

  async function apiRequest(token, method, apiPath, body, extraHeaders) {
    const res = await fetch(`${url}${apiPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(extraHeaders || {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    const text = await res.text()
    let parsed = null
    try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
    return { status: res.status, body: parsed, etag: res.headers.get('etag') }
  }

  async function invalidateTokensInDatabase() {
    const out = execFileSync('docker', ['exec', container, 'psql', '-U', 'ims', '-d', databaseName, '-tAc',
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND (tablename LIKE '%token%' OR tablename LIKE '%session%')"],
      { encoding: 'utf8' }).trim()
    const tables = out.split('\n').map((t) => t.trim()).filter(Boolean)
    const deleted = []
    for (const table of tables) {
      if (!/^[a-zA-Z0-9_]+$/.test(table)) continue
      try {
        execFileSync('docker', ['exec', container, 'psql', '-U', 'ims', '-d', databaseName, '-c', `DELETE FROM "${table}"`], { stdio: 'pipe' })
        deleted.push(table)
      } catch { /* 非纯 token 会话表（如含外键依赖）跳过，记录 */ }
    }
    return { tablesFound: tables, deletedFrom: deleted }
  }

  async function cleanup() {
    await stopProcess('SIGTERM')
    try { execFileSync('docker', ['exec', container, 'dropdb', '-U', 'ims', '--if-exists', databaseName], { stdio: 'pipe' }) } catch { /* best effort */ }
    fs.rmSync(workDir, { recursive: true, force: true })
  }

  return {
    url,
    username,
    password,
    databaseName,
    container,
    workDir,
    getPid: () => child?.pid ?? null,
    getLogs: () => logs,
    startProcess,
    stopProcess,
    httpToken,
    apiRequest,
    invalidateTokensInDatabase,
    cleanup
  }
}
