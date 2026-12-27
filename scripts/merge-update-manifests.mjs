// 合并 CI 各平台矩阵分别生成的 electron-updater 更新清单（如 mac-arm64 与 mac-x64 的 latest-mac.yml）。
// 直接合并同名文件时后者会覆盖前者，导致某一架构更新时找不到匹配文件。
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'

/**
 * @param {string[]} manifestTexts 同一 channel 文件的多份 YAML 文本
 * @returns {string} 合并后的 YAML
 */
export function mergeChannelManifests(manifestTexts) {
  if (manifestTexts.length === 0) throw new Error('没有可合并的更新清单')
  /** @type {Array<Record<string, any>>} */
  const docs = manifestTexts.map((text) => parse(text))
  const version = docs[0].version
  if (!version || docs.some((doc) => doc.version !== version)) {
    throw new Error(`更新清单版本不一致：${docs.map((doc) => doc.version).join(', ')}`)
  }

  /** @type {Map<string, Record<string, any>>} */
  const filesByUrl = new Map()
  for (const doc of docs) {
    const files = Array.isArray(doc.files) && doc.files.length > 0
      ? doc.files
      : (doc.path ? [{ url: doc.path, sha512: doc.sha512, size: doc.size }] : [])
    for (const file of files) {
      if (!file || !file.url) throw new Error('更新清单包含缺少 url 的文件项')
      const existing = filesByUrl.get(file.url)
      if (existing) {
        if (existing.sha512 !== file.sha512) {
          throw new Error(`同一文件的 sha512 不一致：${file.url}`)
        }
      } else {
        filesByUrl.set(file.url, { ...file })
      }
    }
  }

  const merged = { ...docs[0], files: [...filesByUrl.values()] }
  // 顶层 legacy path/sha512 必须与 files 中其中一项一致，统一对齐第一项，避免冲突
  const firstFile = merged.files[0]
  if (firstFile) {
    merged.path = firstFile.url
    merged.sha512 = firstFile.sha512
    if (firstFile.size !== undefined) merged.size = firstFile.size
  }
  return stringify(merged)
}

function walk(dir) {
  const result = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walk(full))
    else result.push(full)
  }
  return result
}

function main() {
  const [inputDir, outputDir] = process.argv.slice(2)
  if (!inputDir || !outputDir) {
    console.error('用法: node scripts/merge-update-manifests.mjs <下载的 artifact 目录> <输出目录>')
    process.exit(1)
  }
  mkdirSync(outputDir, { recursive: true })

  const allFiles = walk(inputDir)
  const installerExts = new Set(['.dmg', '.zip', '.exe'])
  const isInstaller = (file) => [...installerExts].some((ext) => file.endsWith(ext))

  const seenBasenames = new Set()
  for (const file of allFiles) {
    const name = file.split(/[\\/]/).pop()
    if (isInstaller(file) || file.endsWith('.blockmap')) {
      if (seenBasenames.has(name)) {
        // 同一平台名与版本在不同 artifact 目录重复出现时，内容应一致；保留第一份即可
        continue
      }
      seenBasenames.add(name)
      copyFileSync(file, join(outputDir, name))
    }
  }

  const manifestNames = new Set(
    allFiles
      .map((file) => file.split(/[\\/]/).pop())
      .filter((name) => /^latest.*\.yml$/.test(name))
  )
  if (manifestNames.size === 0) {
    throw new Error('未找到 latest*.yml 更新清单，请确认构建产物包含 yml')
  }
  for (const manifestName of manifestNames) {
    const sources = allFiles
      .filter((file) => file.endsWith(`/${manifestName}`) || file.endsWith(`\\${manifestName}`))
      .map((file) => readFileSync(file, 'utf8'))
    const merged = mergeChannelManifests(sources)
    writeFileSync(join(outputDir, manifestName), merged, 'utf8')
    console.log(`已生成 ${manifestName}（合并 ${sources.length} 份）`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
