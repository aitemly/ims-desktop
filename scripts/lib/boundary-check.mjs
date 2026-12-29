import { builtinModules } from 'node:module'
import { parse } from '@babel/parser'
import path from 'node:path'

const BUILTIN_SET = new Set(builtinModules)

export function isNodeBuiltin(specifier) {
  return specifier.startsWith('node:') || BUILTIN_SET.has(specifier) || specifier === 'sqlite'
}

/**
 * 当前 Renderer 在 Task 03 解耦前允许保留 `window.*Api` / `window.runtime` 的基线文件清单。
 * 规则：不得新增文件、文件数不得超过 16、总出现次数不得超过 59；新 workspace UI 包严格为 0。
 */
export const LEGACY_RENDERER_BRIDGE_FILES = [
  'src/renderer/src/App.tsx',
  'src/renderer/src/components/AuthGate.tsx',
  'src/renderer/src/components/DataSourceSwitcher.tsx',
  'src/renderer/src/components/GoodsExportDialog.tsx',
  'src/renderer/src/components/GoodsForm.tsx',
  'src/renderer/src/components/GoodsImportDialog.tsx',
  'src/renderer/src/components/GoodsStockDialog.tsx',
  'src/renderer/src/components/LoginPage.tsx',
  'src/renderer/src/components/remote/MigrationPanel.tsx',
  'src/renderer/src/components/remote/RemoteProvider.tsx',
  'src/renderer/src/components/remote/RemoteWorkspacePage.tsx',
  'src/renderer/src/components/remote/WorkspaceGate.tsx',
  'src/renderer/src/components/settings/SettingsProvider.tsx',
  'src/renderer/src/components/switch-guard.tsx',
  'src/renderer/src/components/update/UpdateProvider.tsx',
  'src/renderer/src/components/use-data-source-state.ts'
]

export const LEGACY_RENDERER_BRIDGE_LIMIT = {
  maxFiles: LEGACY_RENDERER_BRIDGE_FILES.length,
  maxOccurrences: 59,
  allowedFiles: new Set(LEGACY_RENDERER_BRIDGE_FILES)
}

export function boundaryForPath(relPath) {
  const normalized = relPath.replaceAll(path.sep, '/')
  if (normalized.startsWith('packages/contracts/')) return 'contracts'
  if (normalized.startsWith('src/shared/')) return 'shared-forwarder'
  if (normalized.startsWith('packages/local-service/')) return 'local-service'
  if (normalized.startsWith('packages/adapter-remote/')) return 'adapter-remote'
  if (normalized.startsWith('apps/ui/') || normalized.startsWith('packages/ui/')) return 'ui-workspace'
  if (normalized.startsWith('src/renderer/')) return 'ui-legacy'
  return null
}

function isReferenceIdentifier(node, parent) {
  if (!parent) return true
  if ((parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') && parent.property === node && !parent.computed) return false
  if (parent.type === 'ObjectProperty' && parent.key === node && !parent.computed && parent.value !== node) return false
  if (parent.type === 'ObjectMethod' && parent.key === node && !parent.computed) return false
  if (parent.type === 'ClassMethod' && parent.key === node && !parent.computed) return false
  if (parent.type === 'ClassProperty' && parent.key === node && !parent.computed) return false
  if ((parent.type === 'TSPropertySignature' || parent.type === 'TSMethodSignature') && parent.key === node && !parent.computed) return false
  if (parent.type && parent.type.startsWith('Import') && parent.type.endsWith('Specifier')) return false
  if (parent.type === 'ExportSpecifier' || parent.type === 'ExportDefaultSpecifier' || parent.type === 'ExportNamespaceSpecifier') return false
  if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') return false
  return true
}

function walk(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent)
    return
  }
  if (typeof node.type === 'string') visit(node, parent)
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue
    if (value && typeof value === 'object') walk(value, visit, node)
  }
}

function importHasRuntimeBinding(node) {
  if (node.importKind === 'type') return false
  if (!node.specifiers || node.specifiers.length === 0) return true
  return node.specifiers.some((spec) => spec.importKind !== 'type')
}

function exportHasRuntimeBinding(node) {
  if (node.exportKind === 'type') return false
  const specs = node.specifiers ?? []
  if (specs.length === 0) return true
  return specs.some((spec) => spec.exportKind !== 'type')
}

function stringLiteralArg(valueNode) {
  if (!valueNode) return null
  if (valueNode.type === 'StringLiteral') return valueNode.value
  return null
}

export function analyzeFile(filePath, code) {
  const relPath = filePath.replaceAll('\\', '/')
  const plugins = relPath.endsWith('.tsx') || relPath.endsWith('.jsx') ? ['typescript', 'jsx'] : ['typescript']
  const ast = parse(code, { sourceType: 'module', plugins, allowReturnOutsideFunction: false })
  const imports = []
  const globalRefs = []
  const bridgeRefs = []
  const typeRefs = []
  const tripleSlashRefs = []

  for (const match of code.matchAll(/\/\/\/\s*<reference\b([^>]*)>/g)) {
    const attr = /(?:types|path)\s*=\s*["']([^"']+)["']/.exec(match[1] ?? '')
    tripleSlashRefs.push(attr ? attr[1] : match[0])
  }

  const collectSpec = (specifier, kind, line) => {
    imports.push({ specifier, kind, line })
  }

  walk(ast.program, (node, parent) => {
    if (node.type === 'ImportDeclaration') {
      const kind = importHasRuntimeBinding(node) ? 'runtime-import' : 'type-import'
      collectSpec(node.source.value, kind, node.loc.start.line)
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) {
        const kind = exportHasRuntimeBinding(node) ? 'runtime-import' : 'type-import'
        collectSpec(node.source.value, kind, node.loc.start.line)
      }
    } else if (node.type === 'TSImportType') {
      const value = stringLiteralArg(node.argument) ?? stringLiteralArg(node.parameter)
      collectSpec(value, 'type-import', node.loc.start.line)
    } else if (node.type === 'ImportExpression') {
      collectSpec(stringLiteralArg(node.source), 'runtime-import', node.loc.start.line)
    } else if (node.type === 'CallExpression') {
      if (node.callee?.type === 'Import') {
        collectSpec(stringLiteralArg(node.arguments?.[0]), 'runtime-import', node.loc.start.line)
      } else if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
        collectSpec(stringLiteralArg(node.arguments?.[0]), 'runtime-import', node.loc.start.line)
      }
    } else if (node.type === 'TSTypeReference') {
      const typeName = node.typeName
      if (typeName?.type === 'Identifier' && (typeName.name === 'Buffer' || typeName.name === 'NodeJS')) {
        typeRefs.push({ name: typeName.name, line: node.loc.start.line })
      } else if (typeName?.type === 'TSQualifiedName' && typeName.left?.name === 'NodeJS') {
        typeRefs.push({ name: `NodeJS.${typeName.right?.name ?? ''}`, line: node.loc.start.line })
      }
    }

    if (node.type === 'Identifier' && isReferenceIdentifier(node, parent)) {
      if (['process', 'Buffer', '__dirname', '__filename', 'window', 'global'].includes(node.name)) {
        globalRefs.push({ name: node.name, line: node.loc.start.line })
      }
      if (node.name === 'window' && parent) {
        const isWindowBridge = (
          (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
          parent.object === node &&
          ((parent.property.type === 'Identifier' && !parent.computed &&
            (parent.property.name.endsWith('Api') || parent.property.name === 'runtime')) ||
           (parent.property.type === 'StringLiteral' && /Api$|^runtime$/.test(parent.property.value)))
        )
        if (isWindowBridge) bridgeRefs.push({ line: node.loc.start.line, column: node.loc.start.column })
      }
    }
  })

  return { filePath: relPath, imports, globalRefs, bridgeRefs, typeRefs, tripleSlashRefs }
}

function resolveRelative(relFilePath, specifier) {
  if (!specifier || !specifier.startsWith('.')) return null
  return path.posix.normalize(path.posix.join(path.posix.dirname(relFilePath), specifier))
}

const ELECTRON_MODULES = new Set(['electron', 'electron-updater'])

function isElectronImport(specifier) {
  return ELECTRON_MODULES.has(specifier) || specifier.startsWith('electron/') || specifier.startsWith('@electron/')
}

function isReactImport(specifier) {
  return specifier === 'react' || specifier.startsWith('react/') || specifier === 'react-dom' || specifier.startsWith('react-dom/')
}

function isMainImplementationImport(relPath, specifier) {
  const resolved = resolveRelative(relPath, specifier)
  if (resolved && (resolved === 'src/main' || resolved.startsWith('src/main/'))) return true
  return specifier.startsWith('src/main/') || specifier.startsWith('ims-main/')
}

/**
 * 检查一组已分析文件，返回违规列表（不直接抛异常，便于自检传入正反例）。
 * 每条违规包含 file, boundary, kind, detail。
 */
export function checkAnalyzedFiles(analyses) {
  const violations = []
  const legacyBridgeByFile = new Map()

  for (const analysis of analyses) {
    const relPath = analysis.filePath.replaceAll('\\', '/')
    const boundary = boundaryForPath(relPath)
    if (!boundary) continue

    const fail = (kind, detail, line) => {
      violations.push({ file: relPath, boundary, kind, detail, line: line ?? 0 })
    }

    for (const item of analysis.imports) {
      const spec = item.specifier
      const tag = item.kind === 'type-import' ? '类型引用' : '运行时依赖'
      if (spec === null || spec === undefined) {
        fail(item.kind, `${tag}使用了非字面量模块标识符（无法静态审计）`, item.line)
        continue
      }

      if (boundary === 'contracts') {
        if (isElectronImport(spec)) fail(item.kind, `contracts 禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `contracts 禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (isReactImport(spec)) fail(item.kind, `contracts 禁止${tag} React：${spec}`, item.line)
        else if (spec.startsWith('@ims/local-service') || spec.startsWith('@ims/adapter') || spec.startsWith('@ims/desktop')) {
          fail(item.kind, `contracts 禁止${tag}后台/适配器包：${spec}`, item.line)
        } else {
          const resolved = resolveRelative(relPath, spec)
          if (resolved && !resolved.startsWith('packages/contracts/src/')) {
            fail(item.kind, `contracts 禁止越界相对导入包外源码：${spec} → ${resolved}`, item.line)
          }
          if (spec.startsWith('src/') || spec.startsWith('apps/')) {
            fail(item.kind, `contracts 禁止按源码别名导入宿主代码：${spec}`, item.line)
          }
        }
      } else if (boundary === 'shared-forwarder') {
        if (isElectronImport(spec)) fail(item.kind, `src/shared 兼容层禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `src/shared 兼容层禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (isMainImplementationImport(relPath, spec)) {
          const resolved = resolveRelative(relPath, spec)
          const normalizedResolved = resolved?.replace(/\.(ts|tsx)$/, '')
          if (normalizedResolved !== 'src/main/ipc/channels') {
            fail(item.kind, `src/shared 兼容层除纯通道常量 src/main/ipc/channels 外禁止导入主进程实现：${spec}`, item.line)
          }
        }
      } else if (boundary === 'ui-legacy' || boundary === 'ui-workspace') {
        if (isElectronImport(spec)) fail(item.kind, `UI 禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `UI 禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (boundary === 'ui-workspace' && (spec.includes('local-service') || spec.includes('src/main'))) {
          fail(item.kind, `workspace UI 禁止导入后台实现：${spec}`, item.line)
        }
      } else if (boundary === 'local-service') {
        if (isElectronImport(spec)) fail(item.kind, `local-service 禁止${tag} Electron：${spec}`, item.line)
        else if (isReactImport(spec)) fail(item.kind, `local-service 禁止${tag} React：${spec}`, item.line)
        else if (isMainImplementationImport(relPath, spec)) {
          fail(item.kind, `local-service 禁止${tag}主进程实现：${spec}`, item.line)
        } else if (spec.startsWith('@ims/adapter-remote') || (resolveRelative(relPath, spec)?.startsWith('packages/adapter-remote'))) {
          fail(item.kind, `local-service 禁止${tag}远端适配器：${spec}`, item.line)
        }
      } else if (boundary === 'adapter-remote') {
        if (spec === 'node:sqlite' || spec === 'sqlite') fail(item.kind, `adapter-remote 禁止直连 SQLite：${spec}`, item.line)
        else if (spec.includes('local-service') || resolveRelative(relPath, spec)?.startsWith('packages/local-service')) {
          fail(item.kind, `adapter-remote 禁止依赖 local-service：${spec}`, item.line)
        }
      }
    }

    for (const ref of analysis.tripleSlashRefs) {
      if (boundary === 'contracts' || boundary === 'local-service') {
        if (ref === 'node' || ref.includes('node') || ref.startsWith('../') || ref.startsWith('./')) {
          fail('triple-slash', `${boundary} 禁止 /// <reference> 引用 ${ref}`, 0)
        }
      }
    }

    if (boundary === 'contracts') {
      for (const ref of analysis.globalRefs) {
        fail('global-ref', `contracts 禁止引用环境全局标识符 ${ref.name}（不得依赖 window 或 Node 全局）`, ref.line)
      }
      for (const ref of analysis.typeRefs) {
        fail('type-global-ref', `contracts 禁止引用 Node 全局类型 ${ref.name}`, ref.line)
      }
    } else if (boundary === 'local-service') {
      for (const ref of analysis.globalRefs) {
        if (ref.name === 'window') fail('global-ref', `local-service 为纯 Node 服务，禁止引用 window 全局`, ref.line)
      }
    }

    if (boundary === 'ui-workspace') {
      for (const ref of analysis.bridgeRefs) {
        fail('bridge-global', `workspace UI 禁止直接访问全局 Bridge window.*Api / window.runtime（应使用注入的客户端）`, ref.line)
      }
    } else if (boundary === 'ui-legacy' && analysis.bridgeRefs.length > 0) {
      if (!LEGACY_RENDERER_BRIDGE_LIMIT.allowedFiles.has(relPath)) {
        fail('bridge-global', `既有 Renderer 中新增了 window.*Api/window.runtime 引用文件（Task 03 解耦前仅允许既有 16 个基线文件且不新增）`, analysis.bridgeRefs[0].line)
      } else {
        legacyBridgeByFile.set(relPath, analysis.bridgeRefs.length)
      }
    }
  }

  const legacyFileCount = legacyBridgeByFile.size
  const legacyTotal = [...legacyBridgeByFile.values()].reduce((a, b) => a + b, 0)
  if (legacyFileCount > LEGACY_RENDERER_BRIDGE_LIMIT.maxFiles || legacyTotal > LEGACY_RENDERER_BRIDGE_LIMIT.maxOccurrences) {
    violations.push({
      file: 'src/renderer/',
      boundary: 'ui-legacy',
      kind: 'bridge-global-budget',
      detail: `Renderer 全局 Bridge 引用超过基线上限：文件 ${legacyFileCount}/${LEGACY_RENDERER_BRIDGE_LIMIT.maxFiles}、出现次数 ${legacyTotal}/${LEGACY_RENDERER_BRIDGE_LIMIT.maxOccurrences}`,
      line: 0
    })
  }

  return violations
}

export function checkSources(files) {
  return checkAnalyzedFiles(files.map(({ filePath, code }) => analyzeFile(filePath, code)))
}
