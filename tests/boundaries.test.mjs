import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { checkSources, LEGACY_RENDERER_BRIDGE_FILES } from '../scripts/lib/boundary-check.mjs'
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
    { code: "export type { Goods } from '../../../../src/main/goods.ts'", expectKind: 'type-import' },
    { code: "import type { ReactNode } from 'react'\nexport type X = ReactNode", expectKind: 'type-import' },
    { code: "import { app } from 'electron'\napp.whenReady()", expectKind: 'runtime-import' },
    { code: "import { DatabaseSync } from 'node:sqlite'\nexport const db = new DatabaseSync(':memory:')", expectKind: 'runtime-import' },
    { code: "const fs = require('node:fs')\nexport const r = fs.readFileSync", expectKind: 'runtime-import' },
    { code: "export async function load() { return import('electron') }", expectKind: 'runtime-import' },
    { code: "export function load(name: string) { return import(name) }", expectKind: 'runtime-import' },
    { code: "/// <reference types=\"node\" />\nexport const x = 1", expectKind: 'triple-slash' }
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
    "export const w = window.localStorage",
    'export type B = Buffer',
    'export type Env = NodeJS.ProcessEnv'
  ]) {
    const violations = checkSources([{ filePath: 'packages/contracts/src/globals.ts', code }])
    assert.ok(violations.length > 0, `expected global violation for: ${code}`)
  }

  // 属性键、属性访问和字符串/注释里的文字不应误判为 Node 全局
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

test('UI boundaries forbid Electron and Node imports (type and runtime), and forbid global Bridge access in workspace UI', () => {
  for (const code of [
    "import type { IpcMainInvokeEvent } from 'electron'\nexport type X = IpcMainInvokeEvent",
    "import { ipcRenderer } from 'electron'\nexport const x = ipcRenderer",
    "import path from 'node:path'\nexport const p = path.join('a')"
  ]) {
    for (const filePath of ['apps/ui/src/App.ts', 'src/renderer/src/new-helper.ts']) {
      const violations = checkSources([{ filePath, code }])
      assert.ok(violations.length > 0, `expected UI import violation at ${filePath}: ${code}`)
    }
  }

  const bridgeWorkspace = checkSources([{
    filePath: 'apps/ui/src/Widget.tsx',
    code: 'export function f() { return window.goodsApi.list() }'
  }])
  assert.ok(bridgeWorkspace.some((v) => v.kind === 'bridge-global'))

  const bridgeLegacyNewFile = checkSources([{
    filePath: 'src/renderer/src/NewBridgeConsumer.ts',
    code: 'export function f() { return window.dataSourceApi.getState() }'
  }])
  assert.ok(bridgeLegacyNewFile.some((v) => v.kind === 'bridge-global'), 'legacy renderer must not gain new bridge-coupled files')

  // 契约和纯 UI 工具在 workspace UI 中合法
  const validUi = checkSources([{
    filePath: 'apps/ui/src/Good.tsx',
    code: "import type { Goods, GoodsClient } from '@ims/contracts'\nexport type Props = { goods: Goods; api: GoodsClient }"
  }])
  assert.deepEqual(validUi, [])
})

test('legacy renderer budget only shrinks: budget allows baseline file list but never grows over 16 files / 59 calls', () => {
  const file = LEGACY_RENDERER_BRIDGE_FILES[0]
  const single = checkSources([{
    filePath: file,
    code: 'export function a() { return window.goodsApi.list() }'
  }])
  assert.deepEqual(single, [], 'existing baseline bridge file within budget remains allowed during transition')

  // 构造 17 个白名单外文件（17 > 16 且不在白名单）
  const tooManyFiles = Array.from({ length: 17 }, (_, i) => ({
    filePath: `src/renderer/src/extra-${i}.ts`,
    code: 'export const x = window.goodsApi.list()'
  }))
  const violations = checkSources(tooManyFiles)
  assert.ok(violations.some((v) => v.kind === 'bridge-global'))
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
  assert.ok(result.checkedFiles >= 70, 'expected to scan all contracts, shared and renderer files')

  const cliOut = execFileSync(process.execPath, ['scripts/check-boundaries.mjs'], { cwd: repoRoot, encoding: 'utf8' })
  assert.match(cliOut, /Boundary check passed/)
})
