const readline = require('node:readline')
const path = require('node:path')
const { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen } = require('electron')

const realElectron = { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen }
globalThis.__imsVariantHarnessElectron = realElectron

app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])

let vite = null
let comp = null
let win = null
let mods = {}

async function ensureWindow() {
  if (win && !win.isDestroyed()) return win
  win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.resolve(__dirname, '../../out/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  await win.loadURL('about:blank')
  return win
}

function send(id, payload) {
  process.stdout.write(`@@RES@@${JSON.stringify({ id, ...payload })}\n`)
}

class NoopUpdater {
  constructor() { this.handlers = {} }
  on() { return this }
  setFeedURL() {}
  async checkForUpdates() { return { isUpdateAvailable: false } }
  async downloadUpdate() { return [] }
  quitAndInstall() {}
}

async function handleCommand(msg) {
  const { id, cmd, args = {} } = msg
  try {
    if (cmd === 'ping') return send(id, { ok: true, result: { ready: true, pid: process.pid } })

    if (cmd === 'boot') {
      if (!vite) {
        const { createTestViteServer } = await import('./test-server.mjs')
        vite = await createTestViteServer({
          root: path.resolve(__dirname, '../..'),
          configFile: false,
          server: { middlewareMode: true, hmr: false, ws: false, watch: null },
          optimizeDeps: { noDiscovery: true, include: [] },
          appType: 'custom',
          ssr: { noExternal: ['electron'] },
          plugins: [{
            name: 'variant-harness-electron', enforce: 'pre',
            resolveId(eid) { return eid === 'electron' ? '\0vh-electron' : null },
            load(eid) {
              if (eid !== '\0vh-electron') return null
              return [
                'const e = globalThis.__imsVariantHarnessElectron',
                'export default e',
                'export const { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen } = e'
              ].join('\n')
            }
          }]
        })
        const bootstrapMod = await vite.ssrLoadModule('/src/main/bootstrap.ts')
        const remoteCompMod = await vite.ssrLoadModule('/src/main/composition.ts')
        const imageProtocolMod = await vite.ssrLoadModule('/src/main/image-protocol.ts')
        mods = { bootstrapMod, remoteCompMod, imageProtocolMod }
      }

      const registerProtocol = (opts) => {
        try { protocol.unhandle('ims-image') } catch {}
        mods.imageProtocolMod.handleGoodsImageProtocol(opts)
      }

      if (args.kind === 'dual-source') {
        comp = await mods.bootstrapMod.bootstrapMainServices({
          userDataDir: args.userDataDir,
          updater: new NoopUpdater(),
          appVersion: '0.10.1',
          isPackaged: false,
          enableLocalService: true,
          enableRemoteDataBackend: true,
          defaultSource: 'local',
          registerProtocol
        })
      } else {
        comp = await mods.remoteCompMod.composeDesktop({
          userDataDir: args.userDataDir,
          updater: new NoopUpdater(),
          appVersion: '0.10.1',
          isPackaged: false,
          enableRemoteDataBackend: args.enableRemoteDataBackend ?? args.kind !== 'no-source',
          defaultSource: args.defaultSource ?? (args.kind === 'no-source' ? null : 'remote'),
          registerProtocol
        })
      }

      return send(id, { ok: true, result: { state: comp.dataSourceManager.getState(), localPid: comp.localServiceProcess?.getStatus().pid ?? null, mainPid: process.pid } })
    }

    if (cmd === 'manager') {
      const fn = comp.dataSourceManager[args.method]
      if (typeof fn !== 'function') throw new Error(`unknown manager method ${args.method}`)
      const rawArgs = args.args || []
      const callArgs = args.method === 'previewImport' && Array.isArray(rawArgs[0]) ? [Uint8Array.from(rawArgs[0]), ...rawArgs.slice(1)] : rawArgs
      const value = await fn.apply(comp.dataSourceManager, callArgs)
      return send(id, { ok: true, result: value === undefined ? null : value })
    }

    if (cmd === 'remote') {
      const value = await comp.remoteService[args.method](...(args.args || []))
      return send(id, { ok: true, result: value })
    }

    if (cmd === 'evalWindow') {
      await ensureWindow()
      const value = await win.webContents.executeJavaScript(args.code, true)
      return send(id, { ok: true, result: value === undefined ? null : value })
    }

    if (cmd === 'exportSave') {
      await ensureWindow()
      const original = dialog.showSaveDialog
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: args.savePath })
      try {
        const result = await win.webContents.executeJavaScript(`(async () => {
          const prep = await window.goodsTransferApi.prepareExport(${JSON.stringify(args.request)});
          if (!prep.ok) return { prep };
          const saved = await window.goodsTransferApi.saveExport(prep.value.token);
          return { ok: prep.ok && saved.ok && !saved.canceled, rowCount: prep.value.rowCount, html: prep.value.html, saved, prepMessage: prep.message ?? null };
        })()`, true)
        return send(id, { ok: true, result })
      } finally {
        dialog.showSaveDialog = original
        if (win && !win.isDestroyed()) win.destroy()
        win = null
      }
    }

    if (cmd === 'statusInfo') {
      return send(id, {
        ok: true,
        result: {
          state: comp.dataSourceManager.getState(),
          remote: await comp.remoteService.getState(),
          localPid: comp.localServiceProcess?.getStatus().pid ?? null,
          localStatus: comp.localServiceProcess?.getStatus() ?? null
        }
      })
    }

    if (cmd === 'quit') {
      if (win && !win.isDestroyed()) win.destroy()
      win = null
      if (comp) await comp.closeAll()
      send(id, { ok: true, result: { closed: true } })
      setTimeout(() => app.exit(0), 50)
      return
    }

    throw new Error(`unknown command: ${cmd}`)
  } catch (error) {
    send(id, { ok: false, error: error && error.message || String(error), code: error && error.code || null })
  }
}

app.whenReady().then(() => {
  const rl = readline.createInterface({ input: process.stdin })
  const chain = { p: Promise.resolve() }
  rl.on('line', (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    chain.p = chain.p.then(() => handleCommand(msg))
  })
})

process.on('uncaughtException', (err) => {
  process.stderr.write(`HARNESS_UNCAUGHT ${err && err.stack || err}\n`)
})
