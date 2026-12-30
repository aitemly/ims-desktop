import { existsSync, statSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from '@babel/parser'

function tryResolveFile(rootDir, relBase) {
  const clean = relBase.replace(/\.(js|mjs|cjs)$/, '.ts')
  const candidates = [
    `${relBase}`,
    `${clean}`,
    `${relBase.replace(/\.tsx?$/, '')}.ts`,
    `${relBase.replace(/\.tsx?$/, '')}.tsx`,
    `${relBase}/index.ts`,
    `${relBase}/index.tsx`
  ]
  for (const c of candidates) {
    const full = path.join(rootDir, c)
    if (existsSync(full) && statSync(full).isFile() && !c.includes('..')) return c
  }
  return null
}

/**
 * 基于 AST 的源码静态运行时依赖图（不含 type-only 导入，也不递归 node_modules 包内部）。
 * 用于入口级证据：证明纯远端/无源入口静态依赖闭包不含本地服务包、子进程入口或本地组合实现。
 */
export function collectRuntimeImportGraph(rootDir, entryRelPath) {
  const entry = tryResolveFile(rootDir, entryRelPath)
  if (!entry) throw new Error(`入口文件不存在：${entryRelPath}`)
  const visited = new Set()
  const externalPackages = new Set()
  const electronNamedImports = new Set()
  const queue = [entry]

  while (queue.length > 0) {
    const rel = queue.shift()
    if (visited.has(rel)) continue
    visited.add(rel)
    const code = readFileSync(path.join(rootDir, rel), 'utf8')
    const isTsx = rel.endsWith('.tsx') || rel.endsWith('.jsx')
    const ast = parse(code, { sourceType: 'module', plugins: isTsx ? ['typescript', 'jsx'] : ['typescript'] })

    const links = []
    for (const node of ast.program.body) {
      if (node.type === 'ImportDeclaration') {
        const isTypeOnly = node.importKind === 'type' ||
          (node.specifiers.length > 0 && node.specifiers.every((s) => s.importKind === 'type'))
        if (node.source.value === 'electron' && !isTypeOnly) {
          for (const spec of node.specifiers) {
            if (spec.type === 'ImportSpecifier') electronNamedImports.add(spec.imported.name ?? spec.imported.value)
          }
        }
        if (!isTypeOnly) links.push(node.source.value)
      } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
        if (node.exportKind !== 'type') links.push(node.source.value)
      } else if (node.type === 'ImportExpression') {
        if (node.source?.type === 'StringLiteral') links.push(node.source.value)
      }
    }

    for (const spec of links) {
      if (spec.startsWith('.')) {
        const resolved = tryResolveFile(rootDir, path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)))
        if (resolved) queue.push(resolved)
      } else if (spec === '@ims/contracts') {
        queue.push('packages/contracts/src/index.ts')
      } else if (spec.startsWith('@ims/contracts/')) {
        const sub = spec.slice('@ims/contracts/'.length)
        const resolved = tryResolveFile(rootDir, `packages/contracts/src/${sub}`)
        if (resolved) queue.push(resolved)
      } else if (spec === '@ims/ui') {
        queue.push('apps/ui/src/index.ts')
      } else if (spec === '@ims/local-service' || spec.startsWith('@ims/local-service/')) {
        externalPackages.add(spec)
      } else {
        const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
        externalPackages.add(pkg)
      }
    }
  }

  return {
    entry: relPathClean(entryRelPath),
    files: [...visited].sort(),
    externalPackages: [...externalPackages].sort(),
    electronNamedImports: [...electronNamedImports].sort()
  }
}

function relPathClean(p) {
  return p.replaceAll('\\', '/')
}
