#!/usr/bin/env node
/**
 * 在临时目录（或 --out 指定目录）构建全部 Task 01 隔离基线夹具并执行行为校验。
 *
 * 用法（在 repos/ims-desktop 下）：
 *   node scripts/build-baseline-fixtures.mjs [--out <dir>] [--update-expected] [--keep]
 *
 * 默认使用系统临时目录并在成功后清理；--keep 保留夹具供手工检查。
 * --update-expected 会重写 tests/fixtures/baseline-fixtures.expected.json。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBaselineFixtures } from '../tests/helpers/verify-baseline-fixtures.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const expectedPath = join(repoRoot, 'tests/fixtures/baseline-fixtures.expected.json')

function parseArgs(argv) {
  const options = { out: null, updateExpected: false, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') options.out = resolve(argv[++i])
    else if (arg === '--update-expected') options.updateExpected = true
    else if (arg === '--keep') options.keep = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
const parentDir = options.out ?? await mkdtemp(join(tmpdir(), 'ims-baseline-fixtures-'))
await mkdir(parentDir, { recursive: true })

try {
  const expected = options.updateExpected
    ? null
    : JSON.parse(await readFile(expectedPath, 'utf8'))
  const result = await verifyBaselineFixtures({ parentDir, expected })
  if (options.updateExpected) {
    const ordered = {}
    for (const key of Object.keys(result.summaries).sort()) ordered[key] = result.summaries[key]
    await mkdir(dirname(expectedPath), { recursive: true })
    await writeFile(expectedPath, `${JSON.stringify(ordered, null, 2)}\n`)
    console.log(`Wrote expected baseline summaries to ${expectedPath}`)
  }
  console.log(JSON.stringify({ fixtureCount: Object.keys(result.summaries).length, behaviors: result.behaviors }, null, 2))
  if (options.keep || options.out) console.log(`Fixtures at: ${parentDir}`)
} finally {
  if (!options.keep && !options.out) await rm(parentDir, { recursive: true, force: true })
}
