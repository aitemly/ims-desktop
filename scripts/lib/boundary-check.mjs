import { builtinModules } from 'node:module'
import { parse } from '@babel/parser'
import path from 'node:path'

const BUILTIN_SET = new Set(builtinModules)

export function isNodeBuiltin(specifier) {
  return specifier.startsWith('node:') || BUILTIN_SET.has(specifier) || specifier === 'sqlite'
}

export const DESKTOP_BRIDGE_ADAPTER_FILE = 'src/renderer/src/desktop-adapter.ts'

export function boundaryForPath(relPath) {
  const normalized = relPath.replaceAll(path.sep, '/')
  if (normalized.startsWith('packages/contracts/src/')) return 'contracts'
  if (normalized === 'src/main/local-process/rpc-client.ts') return 'local-process-rpc-client'
  if (
    normalized === 'src/main/image-protocol.ts' ||
    normalized === 'src/main/desktop-runner.ts' ||
    normalized === 'src/main/goods.ts' ||
    normalized === 'src/main/composition.ts' ||
    normalized === 'src/main/entries/remote-only-main.ts' ||
    normalized === 'src/main/entries/no-source-main.ts'
  ) return 'remote-only-host'
  if (normalized === 'src/main/migration/service.ts') return 'migration-coordinator'
  if (normalized === 'src/main/goods-transfer.ts') return 'transfer-orchestrator'
  if (normalized.startsWith('src/main/app-storage/')) return 'app-storage'
  if (normalized.startsWith('packages/local-service/')) return 'local-service'
  if (normalized.startsWith('packages/excel-import/')) return 'excel-import'
  if (normalized.startsWith('packages/adapter/')) return 'adapter'
  if (normalized.startsWith('packages/mock-service/src/')) return 'mock-service'
  if (normalized.startsWith('apps/ui/src/') || normalized.startsWith('packages/ui/src/')) return 'ui-workspace'
  if (normalized.startsWith('src/renderer/')) return 'desktop-shell'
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
      if (node.name === 'getDatabase' && parent && parent.type === 'CallExpression' && parent.callee === node) {
        globalRefs.push({ name: 'getDatabase', line: node.loc.start.line })
      }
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

function resolvedWithin(relFilePath, specifier, prefix) {
  const resolved = resolveRelative(relFilePath, specifier)
  return resolved !== null && resolved.startsWith(prefix)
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

  for (const analysis of analyses) {
    const relPath = analysis.filePath.replaceAll('\\', '/')
    const boundary = boundaryForPath(relPath)
    if (!boundary) {
      for (const item of analysis.imports) {
        const sp = item.specifier
        if (typeof sp === 'string' && (sp.includes('src/shared/') || (resolveRelative(relPath, sp) ?? '').startsWith('src/shared/'))) {
          violations.push({ file: relPath, boundary: 'none', kind: 'legacy-shared', detail: `禁止引用已删除的 src/shared：${sp}`, line: item.line })
        }
      }
      continue
    }

    const fail = (kind, detail, line) => {
      violations.push({ file: relPath, boundary, kind, detail, line: line ?? 0 })
    }

    for (const item of analysis.imports) {
      const spec = item.specifier
      const tag = item.kind === 'type-import' ? '类型引用' : '运行时依赖'
      if (typeof spec === 'string' && (spec.startsWith('src/shared') || (resolveRelative(relPath, spec) ?? '').startsWith('src/shared/'))) {
        fail('legacy-shared', `旧 src/shared 转发层已删除，禁止引用：${spec}`, item.line)
      }
      if (spec === null || spec === undefined) {
        fail(item.kind, `${tag}使用了非字面量模块标识符（无法静态审计）`, item.line)
        continue
      }

      if (boundary === 'contracts') {
        if (isElectronImport(spec)) fail(item.kind, `contracts 禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `contracts 禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (isReactImport(spec)) fail(item.kind, `contracts 禁止${tag} React：${spec}`, item.line)
        else if (spec.startsWith('@ims/local-service') || spec.startsWith('@ims/adapter') || spec.startsWith('@ims/desktop') || spec.startsWith('@ims/ui') || spec.startsWith('@ims/mock-service')) {
          fail(item.kind, `contracts 禁止${tag}上层/后台包：${spec}`, item.line)
        } else {
          const resolved = resolveRelative(relPath, spec)
          if (resolved && !resolved.startsWith('packages/contracts/src/')) {
            fail(item.kind, `contracts 禁止越界相对导入包外源码：${spec} → ${resolved}`, item.line)
          }
          if (spec.startsWith('src/') || spec.startsWith('apps/')) {
            fail(item.kind, `contracts 禁止按源码别名导入宿主代码：${spec}`, item.line)
          }
        }
      } else if (boundary === 'ui-workspace') {
        if (isElectronImport(spec)) fail(item.kind, `UI 禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `UI 禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (spec.includes('local-service') || spec.includes('src/main') || spec.startsWith('ims-desktop')) {
          fail(item.kind, `workspace UI 禁止导入后台实现：${spec}`, item.line)
        } else if (spec.startsWith('@ims/mock-service') && !relPath.startsWith('apps/ui/src/browser/')) {
          fail(item.kind, `UI 业务组件禁止导入 @ims/mock-service（仅浏览器入口 apps/ui/src/browser/ 可装配 Mock）：${spec}`, item.line)
        } else {
          const resolved = resolveRelative(relPath, spec)
          if (relPath.startsWith('apps/ui/') && resolved && !resolved.startsWith('apps/ui/src/')) {
            fail(item.kind, `workspace UI 禁止越界相对导入包外源码（请使用包依赖）：${spec} → ${resolved}`, item.line)
          }
        }
      } else if (boundary === 'desktop-shell') {
        if (isElectronImport(spec)) fail(item.kind, `桌面渲染入口禁止${tag} Electron（必须经 Preload 桥）：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `桌面渲染入口禁止${tag} Node 内置模块：${spec}`, item.line)
        else if (spec.startsWith('@ims/mock-service')) {
          fail(item.kind, `桌面渲染入口禁止注入 Mock 服务：${spec}`, item.line)
        } else {
          const resolved = resolveRelative(relPath, spec)
          if (resolved && !(resolved.startsWith('src/renderer/') || resolved === 'src/preload/bridge-types.ts' || resolved === 'src/preload/bridge-types')) {
            fail(item.kind, `桌面渲染入口只允许相对引用本目录文件与 Preload Bridge 类型：${spec} → ${resolved}`, item.line)
          }
        }
      } else if (boundary === 'mock-service') {
        if (isElectronImport(spec)) fail(item.kind, `mock-service 禁止${tag} Electron：${spec}`, item.line)
        else if (isNodeBuiltin(spec)) fail(item.kind, `mock-service 禁止${tag} Node 内置模块（纯内存跨端可运行）：${spec}`, item.line)
        else if (isReactImport(spec)) fail(item.kind, `mock-service 禁止${tag} React：${spec}`, item.line)
        else if (spec.startsWith('@ims/ui') || spec.startsWith('src/main') || spec.startsWith('apps/') || spec.startsWith('@ims/local-service') || spec.startsWith('@ims/adapter')) {
          fail(item.kind, `mock-service 禁止依赖 UI/宿主/后台包：${spec}`, item.line)
        } else {
          const resolved = resolveRelative(relPath, spec)
          if (resolved && !resolved.startsWith('packages/mock-service/src/')) {
            fail(item.kind, `mock-service 禁止越界相对导入包外源码：${spec} → ${resolved}`, item.line)
          }
        }
      } else if (boundary === 'app-storage') {
        if (isElectronImport(spec)) fail(item.kind, `app-storage 核心禁止${tag} Electron（保持纯 Node 存储与迁移逻辑）：${spec}`, item.line)
        else {
          const resolved = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
          const forbiddenTargets = ['src/main/database', 'src/main/goods', 'src/main/goods-images', 'src/main/goods-import', 'src/main/goods-transfer']
          if (forbiddenTargets.some((target) => resolved === target || resolved.startsWith(`${target}-`)) ||
              resolved.startsWith('src/main/migrations') || resolved.startsWith('packages/local-service') || spec.includes('local-service')) {
            fail(item.kind, `app-storage 禁止依赖本地业务实现/业务迁移/旧业务库单例：${spec}`, item.line)
          }
        }
      } else if (boundary === 'excel-import') {
        if (isElectronImport(spec) || isReactImport(spec)) fail(item.kind, 'excel-import 禁止依赖 Electron/React：' + spec, item.line)
        else if (spec.includes('local-service') || spec.startsWith('@ims/adapter') || spec.startsWith('src/main') || spec.startsWith('apps/')) {
          fail(item.kind, 'excel-import 禁止依赖本地服务、远端适配器或宿主：' + spec, item.line)
        } else if (resolveRelative(relPath, spec) && !resolvedWithin(relPath, spec, 'packages/excel-import/src/')) {
          fail(item.kind, 'excel-import 禁止相对越界导入：' + spec, item.line)
        }
      } else if (boundary === 'local-service') {
        if (isElectronImport(spec)) fail(item.kind, `local-service 禁止${tag} Electron：${spec}`, item.line)
        else if (isReactImport(spec)) fail(item.kind, `local-service 禁止${tag} React：${spec}`, item.line)
        else if (isMainImplementationImport(relPath, spec)) {
          fail(item.kind, `local-service 禁止${tag}主进程实现：${spec}`, item.line)
        } else if (spec.startsWith('@ims/adapter') || (resolveRelative(relPath, spec)?.startsWith('packages/adapter'))) {
          fail(item.kind, `local-service 禁止${tag}远端适配器：${spec}`, item.line)
        }
      } else if (boundary === 'local-process-rpc-client') {
        const resolved = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
        if (isElectronImport(spec)) fail(item.kind, `本地 RPC 客户端核心只依赖传输接口，禁止导入 Electron：${spec}`, item.line)
        else if (resolved === 'src/main/database' || resolved === 'src/main/local-service-host' || resolved === 'src/main/goods') fail(item.kind, `本地 RPC 客户端禁止依赖主进程同进程数据库兜底：${spec}`, item.line)
      } else if (boundary === 'remote-only-host') {
        const resolved = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
        if (spec === '@ims/adapter/local' || spec === '@ims/local-service' || spec.startsWith('@ims/local-service/') || (resolved && resolved.startsWith('packages/local-service'))) {
          fail(item.kind, `纯远端/宿主公共模块禁止以任何形式（含类型）解析 @ims/local-service：${spec}`, item.line)
        } else if (resolved && (resolved.startsWith('src/main/local-process') || resolved === 'src/main/bootstrap' || resolved === 'src/main/local-service-host' || resolved === 'src/main/database' || resolved.startsWith('src/main/goods-import') || resolved.startsWith('src/main/migrations') || resolved.startsWith('src/main/migration/') || resolved.startsWith('tests/'))) {
          fail(item.kind, `纯远端/宿主公共模块禁止导入本地服务、子进程或本地测试夹具实现：${spec}`, item.line)
        }
      } else if (boundary === 'migration-coordinator') {
        const resolved = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
        const localTargets = new Set(['src/main/database', 'src/main/goods', 'src/main/goods-images', 'src/main/goods-import'])
        if (isElectronImport(spec)) fail(item.kind, `迁移协调器禁止导入 Electron（窗口事件由宿主回调处理）：${spec}`, item.line)
        else if (['node:sqlite', 'sqlite', 'node:fs', 'node:fs/promises', 'node:path'].includes(spec)) fail(item.kind, `迁移协调器禁止直接操作 SQLite 或本地文件系统：${spec}`, item.line)
        else if (localTargets.has(resolved) || resolved.startsWith('src/main/migrations')) fail(item.kind, `迁移协调器禁止导入本地数据库或本地文件实现：${spec}`, item.line)
        else if (spec.includes('local-service') || resolved.startsWith('packages/local-service') || spec.startsWith('./database') || spec.startsWith('../database')) {
          fail(item.kind, `迁移协调器禁止运行时直连本地实现（本地快照只经受限数据端口）：${spec}`, item.line)
        }
      } else if (boundary === 'transfer-orchestrator') {
        const resolved = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
        const localTargets = new Set(['src/main/database', 'src/main/goods', 'src/main/goods-images', 'src/main/goods-import'])
        if (spec === 'node:sqlite' || spec === 'sqlite') fail(item.kind, `导入导出编排禁止直连 SQLite：${spec}`, item.line)
        else if (localTargets.has(resolved) || resolved.startsWith('src/main/migrations')) fail(item.kind, `导入导出编排禁止导入本地数据库或本地业务读写实现：${spec}`, item.line)
      } else if (boundary === 'adapter') {
        const resolvedAdapter = (resolveRelative(relPath, spec) ?? '').replace(/\.(ts|tsx)$/, '')
        if (spec !== '@ims/contracts' && spec !== '@ims/excel-import' && spec !== 'node:crypto' && !resolvedAdapter.startsWith('packages/adapter/src/')) {
          fail(item.kind, `adapter 仅可引用契约、共享 Excel 导入包、包内模块和 node:crypto：${spec}`, item.line)
        }
      }
    }

    if (boundary === 'migration-coordinator' || boundary === 'transfer-orchestrator') {
      for (const call of analysis.globalRefs.filter((r) => r.name === 'getDatabase')) {
        fail('no-local-db-call', `禁止调用全局 getDatabase()（须使用显式注入的服务快照/端口）`, call.line)
      }
    }

    for (const ref of analysis.tripleSlashRefs) {
      if (boundary === 'contracts' || boundary === 'local-service' || boundary === 'mock-service') {
        if (ref === 'node' || ref.includes('node') || ref.startsWith('../') || ref.startsWith('./')) {
          fail('triple-slash', `${boundary} 禁止 /// <reference> 引用 ${ref}`, 0)
        }
      }
    }

    if (boundary === 'contracts' || boundary === 'mock-service') {
      for (const ref of analysis.globalRefs) {
        fail('global-ref', `${boundary} 禁止引用环境全局标识符 ${ref.name}（不得依赖 window 或 Node 全局）`, ref.line)
      }
      for (const ref of analysis.typeRefs) {
        fail('type-global-ref', `${boundary} 禁止引用 Node 全局类型 ${ref.name}`, ref.line)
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
    } else if (boundary === 'desktop-shell' && relPath !== DESKTOP_BRIDGE_ADAPTER_FILE) {
      for (const ref of analysis.bridgeRefs) {
        fail('bridge-global', `桌面渲染入口仅允许 ${DESKTOP_BRIDGE_ADAPTER_FILE} 访问 Preload 全局 Bridge`, ref.line)
      }
    }
  }

  return violations
}

export function checkSources(files) {
  return checkAnalyzedFiles(files.map(({ filePath, code }) => analyzeFile(filePath, code)))
}
