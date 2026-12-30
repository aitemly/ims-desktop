import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'

export const delay = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitUntil(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (e) { lastError = e }
    await delay(120)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + (lastError.message || lastError) : ''}`)
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try { process.kill(pid, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}

export function psChildren(mainPid) {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    return out.split('\n').map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null
    }).filter((r) => r && r.ppid === mainPid)
  } catch { return [] }
}

export function localUtilityChildren(mainPid) {
  return psChildren(mainPid).filter((r) =>
    r.cmd.includes('local-service-child') ||
    (r.cmd.includes('--type=utility') && !/network\.mojom|audio\.mojom|data_decoder\.mojom|media\.mojom/.test(r.cmd))
  )
}

/** 在临时目录树下查找指定业务库/目录名（返回绝对路径列表） */
export function findNamedPaths(rootDir, names) {
  const wanted = new Set(names)
  const hits = []
  function walk(dir, depth) {
    if (depth > 14 || !fs.existsSync(dir)) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (wanted.has(entry.name)) hits.push(path.join(dir, entry.name))
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(path.join(dir, entry.name), depth + 1)
    }
  }
  walk(rootDir, 0)
  return hits
}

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

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket error')), { once: true })
    })
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }
  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression, timeoutMs = 20000) {
    const res = await Promise.race([
      this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('CDP evaluate timed out: ' + expression.slice(0, 120))), timeoutMs))
    ])
    if (res.exceptionDetails) {
      throw new Error('Renderer evaluate exception: ' + JSON.stringify(res.exceptionDetails.exception?.description || res.exceptionDetails.text))
    }
    return res.result?.value
  }
  close() { try { this.ws.close() } catch {} }
}

async function connectPageCdp(port, timeoutMs = 40000) {
  const start = Date.now()
  let lastErr = null
  while (Date.now() - start < timeoutMs) {
    let client = null
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
        headers: { connection: 'close' }
      })
      if (!res.ok) throw new Error(`CDP HTTP ${res.status}`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (!page) throw new Error('page target not ready')
      client = new CdpClient(page.webSocketDebuggerUrl)
      await Promise.race([
        (async () => { await client.ready; await client.send('Runtime.enable') })(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('CDP handshake timeout')), 3000))
      ])
      return client
    } catch (err) {
      lastErr = err
      if (client) client.close()
    }
    await delay(250)
  }
  throw new Error(`Timed out connecting to CDP on port ${port}${lastErr ? ': ' + (lastErr.message || lastErr) : ''}`)
}

/** 用隔离的 HOME / CFFIXED_USER_HOME / XDG_* 启动真实打包二进制（防呆隔离用户默认目录） */
export async function spawnPackagedApp(executable, fakeHome, extraEnv = {}) {
  fs.mkdirSync(path.join(fakeHome, 'Library/Application Support'), { recursive: true })
  const port = await freePort()
  const child = spawn(executable, [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + path.join(fakeHome, 'chromium-user-data'),
    '--no-first-run'
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: fakeHome,
      CFFIXED_USER_HOME: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
      XDG_DATA_HOME: path.join(fakeHome, '.local/share'),
      XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
      IMS_REMOTE_SESSION_PERSISTENCE: 'memory',
      ...extraEnv
    }
  })
  const logs = []
  const pushLog = (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) { logs.push(line); if (logs.length > 250) logs.shift() }
    }
  }
  child.stdout.on('data', pushLog)
  child.stderr.on('data', pushLog)
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  return {
    child,
    pid: child.pid,
    port,
    logs,
    exitPromise,
    async connectCdp(timeoutMs = 40000) {
      return connectPageCdp(port, timeoutMs)
    },
    async stopGracefully() {
      if (!isPidAlive(child.pid)) { await exitPromise; return }
      process.kill(child.pid, 'SIGTERM')
      let exited = await Promise.race([exitPromise, delay(7000).then(() => null)])
      if (!exited) {
        try { child.kill('SIGKILL') } catch {}
        await Promise.race([exitPromise, delay(4000)])
      }
      // 给 OS 回收子进程一点时间
      await delay(250)
    }
  }
}

/** 启动 variant-electron-harness.cjs 子进程并通过行 JSON 协议发送命令 */
export function createHarnessClient(electronBinary, rootDir) {
  const child = spawn(electronBinary, ['tests/helpers/variant-electron-harness.cjs'], {
    cwd: rootDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, IMS_REMOTE_SESSION_PERSISTENCE: 'memory' }
  })
  let nextId = 1
  const pending = new Map()
  const stderrLines = []
  child.stderr.on('data', (b) => { stderrLines.push(b.toString()); if (stderrLines.length > 50) stderrLines.shift() })
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    if (!line.startsWith('@@RES@@')) return
    try {
      const msg = JSON.parse(line.slice('@@RES@@'.length))
      const fn = pending.get(msg.id)
      if (fn) { pending.delete(msg.id); fn(msg) }
    } catch { /* ignore */ }
  })
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))

  return {
    pid: child.pid,
    getStderr: () => stderrLines.join(''),
    async send(cmd, args = {}, timeoutMs = 60000) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`harness command ${cmd} timed out: ${stderrLines.slice(-5).join('')}`)), timeoutMs)
        pending.set(id, (msg) => {
          clearTimeout(timer)
          if (msg.ok) resolve(msg.result)
          else reject(Object.assign(new Error(msg.error || 'harness command failed'), { code: msg.code }))
        })
        child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n')
      })
    },
    async close() {
      if (!isPidAlive(child.pid)) { await exitPromise; return }
      try { await this.send('quit', {}, 20000) } catch {}
      const done = await Promise.race([exitPromise, delay(8000).then(() => null)])
      if (!done && isPidAlive(child.pid)) { try { child.kill('SIGKILL') } catch {} }
      await delay(200)
    }
  }
}
