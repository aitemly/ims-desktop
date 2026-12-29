import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createTestViteServer } from './helpers/test-server.mjs'

let directory
let server
let display
let databaseModule
let runMigrations
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const state = {
  name: metadata.productName,
  paths: new Map(),
  about: null,
  appData: '',
  getPath(name) {
    if (name === 'appData') return this.appData
    return this.paths.get(name) ?? join(this.appData, this.name)
  },
  setPath(name, value) {
    assert.ok(existsSync(value), 'Electron requires the overridden directory to exist')
    this.paths.set(name, value)
  }
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ims-app-display-test-'))
  state.appData = directory
  globalThis.__imsAppDisplayTest = state
  server = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-app-display',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-app-display' : null },
      load(id) {
        if (id !== '\0test-app-display') return null
        return `
          const state = globalThis.__imsAppDisplayTest;
          export const app = {
            getPath: (name) => state.getPath(name),
            setPath: (name, value) => state.setPath(name, value),
            setName: (name) => { state.name = name; },
            getVersion: () => ${JSON.stringify(metadata.version)},
            setAboutPanelOptions: (options) => { state.about = options; }
          };
        `
      }
    }]
  })
  display = await server.ssrLoadModule('/src/main/app-display.ts')
  databaseModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  ;({ runMigrations } = await import('@ims/local-service/migrations'))
})

after(async () => {
  databaseModule?.closeDatabase()
  await server?.close()
  delete globalThis.__imsAppDisplayTest
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('Chinese display names continue to open the existing database and image directory', async () => {
  const legacyDirectory = join(directory, 'IMS Local')
  await mkdir(join(legacyDirectory, 'goods-images'), { recursive: true })
  const imagePath = join(legacyDirectory, 'goods-images', 'retained.png')
  await writeFile(imagePath, 'retained image bytes')
  const database = new DatabaseSync(join(legacyDirectory, 'ims-local.db'))
  try {
    runMigrations(database)
    database.prepare("INSERT INTO goods (name, article_number, image_file, created_at, updated_at) VALUES ('原有货品', 'KEPT-001', 'retained.png', '', '')").run()
  } finally {
    database.close()
  }

  for (const initialName of ['IMS Local', '货品管理']) {
    state.name = initialName
    state.paths.clear()
    display.configureAppDisplay()
    assert.equal(state.name, '货品管理')
    assert.equal(state.getPath('userData'), legacyDirectory)
    assert.equal(state.getPath('sessionData'), legacyDirectory)
    assert.equal(databaseModule.initializeDatabase().filePath, join(legacyDirectory, 'ims-local.db'))
    assert.equal(databaseModule.getDatabase().prepare('SELECT article_number FROM goods').get().article_number, 'KEPT-001')
    databaseModule.closeDatabase()
    assert.equal(await readFile(imagePath, 'utf8'), 'retained image bytes')
    assert.equal(existsSync(join(directory, '货品管理')), false)
  }
})

test('first launch creates the established data directory before overriding Electron paths', () => {
  state.appData = join(directory, 'fresh-profile')
  state.paths.clear()
  display.configureAppDisplay()
  assert.equal(state.getPath('userData'), join(directory, 'fresh-profile', 'IMS Local'))
  assert.equal(existsSync(state.getPath('userData')), true)
})

test('about panel uses the Chinese name and description while retaining the version and package identity', () => {
  display.configureAboutPanel()
  assert.equal(state.about.applicationName, '货品管理')
  assert.equal(state.about.credits, '本地货品、颜色与库存管理工具')
  assert.equal(state.about.credits, metadata.description)
  assert.equal(state.about.applicationName, metadata.productName)
  assert.equal(state.about.applicationVersion, metadata.version)
  assert.equal(state.about.version, metadata.version)
  assert.equal(metadata.name, 'ims-desktop')
})
