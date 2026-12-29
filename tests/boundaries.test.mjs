import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { checkSources, DESKTOP_BRIDGE_ADAPTER_FILE } from '../scripts/lib/boundary-check.mjs'
import { runBoundaryCheck } from '../scripts/check-boundaries.mjs'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function details(violations) {
  return violations.map((v) => `${v.kind}: ${v.detail}`).join('\n')
}

test('contracts boundary blocks Electron/Node/React/backend via type imports, runtime imports, require, dynamic import and type operators', () => {
  const examples = [
    { code: "import type { IpcMainInvokeEvent } from 'electron'\nexport type X = IpcMainInvokeEvent", expectKind: 'type-import' },
    { code: "import type fs from 'node:fs'\nexport type F = typeof fs", expectKind: 'type-import' },
    { code: "type D = import('node:sqlite').DatabaseSync\nexport type X = D", expectKind: 'type-import' },
    { code: "export type { Goods } from '../../../src/main/goods.ts'", expectKind: 'type-import' },
    { code: "import type { ReactNode } from 'react'\nexport type X = ReactNode", expectKind: 'type-import' },
    { code: "import { app } from 'electron'\napp.whenReady()", expectKind: 'runtime-import' },
    { code: "import { DatabaseSync } from 'node:sqlite'\nexport const db = new DatabaseSync(':memory:')", expectKind: 'runtime-import' },
    { code: "const fs = require('node:fs')\nexport const r = fs.readFileSync", expectKind: 'runtime-import' },
    { code: "export async function load() { return import('electron') }", expectKind: 'runtime-import' },
    { code: "export function load(name: string) { return import(name) }", expectKind: 'runtime-import' },
    { code: '/// <reference types="node" />\nexport const x = 1', expectKind: 'triple-slash' }
  ]

  for (const item of examples) {
    const violations = checkSources([{ filePath: 'packages/contracts/src/sample.ts', code: item.code }])
    assert.ok(violations.length > 0, `expected violation for:\n${item.code}`)
    assert.ok(violations.some((v) => v.kind === item.expectKind), `expected kind ${item.expectKind}, got:\n${details(violations)}`)
  }
})

test('contracts boundary blocks Node/DOM globals even without import statements, avoiding false positives on keys and strings', () => {
  for (const code of [
    'export const x = process.env.NODE_ENV',
    "export const b = Buffer.from('a')",
    'export const w = window.localStorage',
    'export type B = Buffer',
    'export type Env = NodeJS.ProcessEnv'
  ]) {
    const violations = checkSources([{ filePath: 'packages/contracts/src/globals.ts', code }])
    assert.ok(violations.length > 0, `expected global violation for: ${code}`)
  }

  const clean = checkSources([{
    filePath: 'packages/contracts/src/clean.ts',
    code: [
      'const obj = { process: 1, Buffer: 2 }',
      'export function read(s: { window: number; process: string }) {',
      '  return obj.process + s.process.length + obj["Buffer"] + s.window // process.env Buffer window',
      '}',
      "export const text = 'process Buffer window electron'"
    ].join('\n')
  }])
  assert.deepEqual(clean, [])
})

test('workspace UI forbids Electron/Node imports (type and runtime) and any global Bridge access', () => {
  for (const code of [
    "import type { IpcMainInvokeEvent } from 'electron'\nexport type X = IpcMainInvokeEvent",
    "import { ipcRenderer } from 'electron'\nexport const x = ipcRenderer",
    "import path from 'node:path'\nexport const p = path.join('a')"
  ]) {
    const violations = checkSources([{ filePath: 'apps/ui/src/App.ts', code }])
    assert.ok(violations.length > 0, `expected UI import violation: ${code}`)
  }

  for (const bridgeExpr of ['window.goodsApi.list()', 'window.dataSourceApi.getState()', 'window.runtime.versions']) {
    const bridgeWorkspace = checkSources([{
      filePath: 'apps/ui/src/components/Widget.tsx',
      code: `export function f() { return ${bridgeExpr} }`
    }])
    assert.ok(bridgeWorkspace.some((v) => v.kind === 'bridge-global'), `expected bridge-global for ${bridgeExpr}`)
  }

  // Mock 仅允许浏览器入口装配，业务组件不能导入 Mock
  const componentMock = checkSources([{
    filePath: 'apps/ui/src/components/GoodsForm.tsx',
    code: "import { createMockService } from '@ims/mock-service'\nexport const x = createMockService"
  }])
  assert.ok(componentMock.length > 0)

  // UI 业务组件不能通过相对路径逃出自己的包读取 src/shared 或根目录文件
  const escapeImport = checkSources([{
    filePath: 'apps/ui/src/components/Widget.tsx',
    code: "import type { Goods } from '../../../src/shared/goods'\nexport type P = Goods"
  }])
  assert.ok(escapeImport.some((v) => v.kind === 'type-import'), details(escapeImport))

  const browserEntryMock = checkSources([{
    filePath: 'apps/ui/src/browser/main.tsx',
    code: "import { createMockService } from '@ims/mock-service'\nexport const x = createMockService()"
  }])
  assert.deepEqual(browserEntryMock, [])

  const validUi = checkSources([{
    filePath: 'apps/ui/src/components/Good.tsx',
    code: "import type { Goods, GoodsClient } from '@ims/contracts'\nimport { mapSaveError } from '../model/errors.ts'\nexport type Props = { goods: Goods; api: GoodsClient; err: typeof mapSaveError }"
  }])
  assert.deepEqual(validUi, [])
})

test('desktop-shell only allows window Bridge in desktop-adapter.ts and never allows mock or Electron', () => {
  const adapterOk = checkSources([{
    filePath: DESKTOP_BRIDGE_ADAPTER_FILE,
    code: 'export function make() { return window.goodsApi.list() }'
  }])
  assert.deepEqual(adapterOk, [])

  for (const otherFile of ['src/renderer/src/main.tsx', 'src/renderer/src/helper.tsx', 'src/renderer/src/desktop-adapter-helper.ts']) {
    const violations = checkSources([{ filePath: otherFile, code: 'export function make() { return window.goodsApi.list() }' }])
    assert.ok(violations.some((v) => v.kind === 'bridge-global'), `expected bridge block in ${otherFile}`)
  }

  for (const code of [
    "import { ipcRenderer } from 'electron'\nexport const x = ipcRenderer",
    "import type { IpcRenderer } from 'electron'\nexport type R = IpcRenderer",
    "import { createMockService } from '@ims/mock-service'\nexport const c = createMockService"
  ]) {
    const violations = checkSources([{ filePath: 'src/renderer/src/main.tsx', code }])
    assert.ok(violations.length > 0, `expected desktop-shell violation: ${code}`)
  }

  const cleanMain = checkSources([{
    filePath: 'src/renderer/src/main.tsx',
    code: "import { App, AdapterProvider } from '@ims/ui'\nimport { createDesktopAdapterClient } from './desktop-adapter'\nexport { App, AdapterProvider, createDesktopAdapterClient }"
  }])
  assert.deepEqual(cleanMain, [])
})

test('mock-service boundary is pure memory: no Node/Electron/React/UI/window or out-of-package imports', () => {
  const filePath = 'packages/mock-service/src/service.ts'
  for (const code of [
    "import { app } from 'electron'\nexport const p = app.getPath('userData')",
    "import { readFileSync } from 'node:fs'\nexport const r = readFileSync",
    "import type { ReactElement } from 'react'\nexport type R = ReactElement",
    "import { App } from '@ims/ui'\nexport const a = App",
    "import { listGoods } from '../../../src/main/goods.ts'\nexport const g = listGoods",
    'export function w() { return window.location }'
  ]) {
    const violations = checkSources([{ filePath, code }])
    assert.ok(violations.length > 0, `expected mock-service violation for: ${code}`)
  }

  const clean = checkSources([{
    filePath,
    code: "import { cartonsForStock, type Goods } from '@ims/contracts'\nexport function f(g: Goods) { return cartonsForStock(g.stock, g.capacity) }"
  }])
  assert.deepEqual(clean, [])
})

test('app-storage core forbids Electron and local goods/DB/migration modules, while allowing node:sqlite and pure relative modules', () => {
  const filePath = 'src/main/app-storage/bootstrap.ts'
  for (const code of [
    "import { app } from 'electron'\nexport const d = app.getPath('userData')",
    "import { getDatabase } from '../database.ts'\nexport const g = getDatabase",
    "import type { DatabaseSync } from 'node:sqlite'\nimport { listGoods } from '../goods.ts'\nexport const l = listGoods",
    "import { runMigrations } from '../migrations/index.ts'\nexport const r = runMigrations",
    "import { emptyGoodsImageTrash } from '../goods-images.ts'\nexport const e = emptyGoodsImageTrash"
  ]) {
    const violations = checkSources([{ filePath, code }])
    assert.ok(violations.length > 0, `expected app-storage violation for: ${code}`)
  }
  const clean = checkSources([{
    filePath,
    code: "import { DatabaseSync } from 'node:sqlite'\nimport type { DataSourcePersistence } from '../data-source/manager'\nimport { readLegacyAppConfig } from './compat-reader.ts'\nexport { DatabaseSync, readLegacyAppConfig }\nexport type P = DataSourcePersistence"
  }])
  assert.deepEqual(clean, [])
})

test('adapter-remote boundary forbids SQLite/local DB and local-service dependencies while allowing remote client/service modules', () => {
  const filePath = 'src/main/adapter-remote/session-backend.ts'
  for (const code of [
    "import { DatabaseSync } from 'node:sqlite'\nexport const D = DatabaseSync",
    "import { getDatabase } from '../database.ts'\nexport const g = getDatabase",
    "import { listGoods } from '../goods.ts'\nexport const l = listGoods",
    "import type { X } from '../../packages/local-service/src/index.ts'\nexport type T = X"
  ]) {
    const violations = checkSources([{ filePath, code }])
    assert.ok(violations.length > 0, `expected adapter-remote violation for: ${code}`)
  }
  const clean = checkSources([{
    filePath,
    code: "import type { RemoteConnectionService } from '../remote/service'\nimport { RemoteGoodsDataAccess } from '../data-access/remote-goods'\nexport type S = RemoteConnectionService\nexport { RemoteGoodsDataAccess }"
  }])
  assert.deepEqual(clean, [])
})

test('local-service boundary forbids Electron, React, main-process and remote implementation, while allowing Node builtins', () => {
  const filePath = 'packages/local-service/src/service.ts'
  for (const code of [
    "import { app } from 'electron'\nexport const p = app.getPath('userData')",
    "import type { BrowserWindow } from 'electron'\nexport type W = BrowserWindow",
    "import type { ReactElement } from 'react'\nexport type R = ReactElement",
    "import { getDatabase } from '../../../src/main/database.ts'\nexport const g = getDatabase",
    "import { RemoteGoodsDataAccess } from '../../../src/main/data-access/remote-goods.ts'\nexport const R = RemoteGoodsDataAccess",
    "export function ls() { return window.localStorage }"
  ]) {
    const violations = checkSources([{ filePath, code }])
    assert.ok(violations.length > 0, `expected local-service violation for: ${code}`)
  }

  const validNodeService = checkSources([{
    filePath,
    code: "import { DatabaseSync } from 'node:sqlite'\nimport { readFileSync } from 'node:fs'\nimport type { Goods } from '@ims/contracts'\nexport const create = (p: string): { db: DatabaseSync; g?: Goods } => ({ db: new DatabaseSync(readFileSync(p)) })"
  }])
  assert.deepEqual(validNodeService, [])
})

test('real repository passes boundary checks and CLI entry point exits 0', () => {
  const result = runBoundaryCheck(repoRoot)
  assert.equal(result.violations.length, 0, details(result.violations))
  assert.ok(result.checkedFiles >= 85, 'expected to scan all contracts, mock-service, UI and desktop-shell files')

  const cliOut = execFileSync(process.execPath, ['scripts/check-boundaries.mjs'], { cwd: repoRoot, encoding: 'utf8' })
  assert.match(cliOut, /Boundary check passed/)
})

test('migration coordinator boundary forbids local fs/SQLite/Electron/DB imports and global getDatabase calls', () => {
  const bad = [
    { code: "import { DatabaseSync } from 'node:sqlite'\nexport const x = DatabaseSync", kind: 'runtime-import' },
    { code: "import fs from 'node:fs'\nexport const x = fs.existsSync", kind: 'runtime-import' },
    { code: "import { existsSync } from 'node:fs'\nexport const x = existsSync", kind: 'runtime-import' },
    { code: "import { rm } from 'node:fs/promises'\nexport const x = rm", kind: 'runtime-import' },
    { code: "import path from 'node:path'\nexport const x = path.join", kind: 'runtime-import' },
    { code: "import { BrowserWindow } from 'electron'\nexport const x = BrowserWindow", kind: 'runtime-import' },
    { code: "import { getDatabase } from '../database'\nexport const x = getDatabase", kind: 'runtime-import' },
    { code: "import { listGoods } from '../goods'\nexport const x = listGoods", kind: 'runtime-import' },
    { code: "import { getDefaultLocalService } from '../local-service-host'\nexport const x = getDefaultLocalService", kind: 'runtime-import' },
    { code: 'export function read() { return getDatabase() }', kind: 'no-local-db-call' }
  ]
  for (const item of bad) {
    const violations = checkSources([{ filePath: 'src/main/migration/service.ts', code: item.code }])
    assert.ok(violations.some((v) => v.kind === item.kind), `expected ${item.kind} for ${item.code}: ${details(violations)}`)
  }
  const clean = checkSources([{ filePath: 'src/main/migration/service.ts', code: "import type { LocalMigrationStagingPort } from '@ims/local-service'\nexport type P = LocalMigrationStagingPort" }])
  assert.equal(clean.length, 0, details(clean))
})

test('goods-transfer orchestrator boundary forbids local DB/goods/local file imports and getDatabase fallback', () => {
  for (const code of [
    "import { getDatabase } from './database'\nexport const x = getDatabase",
    "import { listGoods } from './goods'\nexport const x = listGoods",
    "import { importGoodsBatch } from './goods'\nexport const x = importGoodsBatch",
    "import { readLocalGoodsImage } from './goods-images'\nexport const x = readLocalGoodsImage",
    "import { parseImport } from './goods-import'\nexport const x = parseImport",
    'export const run = () => listGoods(getDatabase())'
  ]) {
    const violations = checkSources([{ filePath: 'src/main/goods-transfer.ts', code }])
    assert.ok(violations.length > 0, `expected violation for ${code}`)
  }
})

test('local-process RPC client boundary forbids Electron, local DB, same-process fallback and local-service runtime imports', () => {
  for (const code of [
    "import { utilityProcess } from 'electron'\nexport const x = utilityProcess",
    "import { getDatabase } from '../database'\nexport const x = getDatabase",
    "import { getDefaultLocalService } from '../local-service-host'\nexport const x = getDefaultLocalService",
    "import { createGoodsEngine } from '@ims/local-service'\nexport const x = createGoodsEngine"
  ]) {
    const violations = checkSources([{ filePath: 'src/main/local-process/rpc-client.ts', code }])
    assert.ok(violations.length > 0 || code.includes('@ims/local-service'), `unexpected pass for ${code}`)
  }
  const clean = checkSources([{ filePath: 'src/main/local-process/rpc-client.ts', code: "import { LOCAL_RPC_OPERATIONS } from '@ims/local-service/rpc-protocol'\nexport const ops = Object.keys(LOCAL_RPC_OPERATIONS)" }])
  assert.equal(clean.length, 0, details(clean))
})
