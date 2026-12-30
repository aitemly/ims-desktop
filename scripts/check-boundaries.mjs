#!/usr/bin/env node
/**
 * 扫描仓库内受约束边界文件并执行依赖方向检查。
 * 检查同时覆盖类型引用（import type、export type from、TS import('...') type、/// <reference>、Node 类型引用）
 * 与运行时依赖（import、export ... from、动态 import()、require()）以及环境全局标识符引用。
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boundaryForPath, checkAnalyzedFiles, analyzeFile } from './lib/boundary-check.mjs'

const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

export function collectWorkspaceBoundaryFiles(root = defaultRoot) {
  const roots = [
    'packages/contracts',
    'packages/local-service',
    'packages/excel-import',
    'packages/adapter',
    'packages/mock-service',
    'src/main/app-storage',
    'src/main/composition.ts',
    'src/main/migration/service.ts',
    'src/main/local-process/rpc-client.ts',
    'src/main/goods-transfer.ts',
    'src/main/entries',
    'src/main/image-protocol.ts',
    'src/main/desktop-runner.ts',
    'src/main/goods.ts',
    'src/renderer',
    'apps/ui',
    'packages/ui'
  ]
  const results = []
  function walkDir(absDir) {
    if (!existsSync(absDir)) return
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out' || entry.name.startsWith('.')) continue
      const abs = join(absDir, entry.name)
      if (entry.isDirectory()) walkDir(abs)
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        const rel = relative(root, abs).replaceAll('\\', '/')
        if (boundaryForPath(rel)) results.push({ abs, rel })
      }
    }
  }
  for (const dir of roots) {
    const abs = join(root, dir)
    if (existsSync(abs) && statSync(abs).isFile()) {
      const rel = relative(root, abs).replaceAll('\\', '/')
      if (boundaryForPath(rel)) results.push({ abs, rel })
    } else {
      walkDir(abs)
    }
  }
  return results
}

export function runBoundaryCheck(root = defaultRoot) {
  const files = collectWorkspaceBoundaryFiles(root)
  const analyses = files.map(({ abs, rel }) => analyzeFile(rel, readFileSync(abs, 'utf8')))
  return { checkedFiles: files.length, violations: checkAnalyzedFiles(analyses) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checkedFiles, violations } = runBoundaryCheck()
  if (violations.length > 0) {
    console.error(`Boundary check failed: ${violations.length} violation(s)`)
    for (const v of violations) {
      console.error(`  [${v.boundary}] ${v.file}:${v.line || 1} (${v.kind}) ${v.detail}`)
    }
    process.exit(1)
  }
  console.log(`Boundary check passed: ${checkedFiles} files checked across all boundary zones, 0 violations.`)
}
