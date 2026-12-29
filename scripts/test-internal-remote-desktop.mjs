#!/usr/bin/env node
/**
 * Task 05 内部远端构建桌面端到端验收：
 * 启动真实 ims-service（Docker PG18 + 临时数据库），再用真实 Electron 子进程
 * 通过生产 bootstrapMainServices({ enableRemoteDataBackend: true }) 驱动 Preload IPC 与 UI 切换。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const serviceDir = resolve(repoRoot, '..', 'ims-service')
const binary = join(serviceDir, 'target/debug/ims-service')
const container = process.env.IMS_POSTGRES_CONTAINER ?? 'ims-infra-postgres'
const dbName = `ims_t05_desktop_${process.pid}_${Date.now()}`

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const tempRoot = mkdtempSync(join(tmpdir(), 'ims-t05-desktop-parent-'))
let serverProcess = null

try {
  execFileSync('cargo', ['build'], { cwd: serviceDir, stdio: 'pipe' })
  docker(['exec', container, 'createdb', '-U', 'ims', dbName])

  const baseEnv = {
    APP_NAME: 'IMS T05 Desktop Internal Test', APP_ENV: 'local', APP_DEBUG: 'false',
    APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
    DATABASE_URL: `postgres://ims:ims-local-dev@127.0.0.1:55432/${dbName}`,
    IMS_INITIAL_USERNAME: 'desktop-admin', IMS_INITIAL_PASSWORD: 'desktop-' + 'pass-12345',
    FILESYSTEM_DISK: 'local'
  }
  const commandEnv = { ...process.env, ...baseEnv }
  execFileSync(binary, ['migrate', '--force'], { cwd: tempRoot, env: commandEnv, stdio: 'pipe' })
  execFileSync(binary, ['ims:user:create'], { cwd: tempRoot, env: commandEnv, stdio: 'pipe' })

  const port = await new Promise((resolvePromise, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolvePromise(p))
    })
  })
  const serverUrl = `http://127.0.0.1:${port}`
  serverProcess = spawn(binary, [], {
    cwd: tempRoot,
    env: { ...commandEnv, APP_URL: serverUrl, SERVER_PORT: String(port), SERVER_HOST: '127.0.0.1' },
    stdio: 'ignore'
  })
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${serverUrl}/up`)).ok) break } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100))
  }

  const electronBin = join(repoRoot, 'node_modules/.bin/electron')
  const result = spawnSync(electronBin, [join(repoRoot, 'tests/internal-remote-desktop.electron.cjs')], {
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      IMS_T05_SERVER_URL: serverUrl,
      IMS_T05_USERNAME: baseEnv.IMS_INITIAL_USERNAME,
      IMS_T05_PASSWORD: baseEnv.IMS_INITIAL_PASSWORD,
      IMS_T05_USER_DATA: tempRoot
    }
  })
  process.stdout.write(result.stdout)
  if (result.status !== 0) {
    process.stderr.write(result.stderr + '\n')
    process.exit(1)
  }
  assert.match(result.stdout, /PASS internal-remote-enabled desktop E2E/)
  console.log('PASS internal remote-enabled Electron desktop against real ims-service')
} finally {
  if (serverProcess && serverProcess.exitCode === null) serverProcess.kill('SIGTERM')
  try { docker(['exec', container, 'dropdb', '-U', 'ims', '--if-exists', dbName]) } catch { /* ignore */ }
  rmSync(tempRoot, { recursive: true, force: true })
}
