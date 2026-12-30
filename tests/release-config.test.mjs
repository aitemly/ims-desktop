import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadConfigFromFile } from 'electron-vite'
import YAML from 'yaml'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (rel) => JSON.parse(readFileSync(path.join(rootDir, rel), 'utf8'))
const readYaml = (rel) => YAML.parse(readFileSync(path.join(rootDir, rel), 'utf8'))

test('electron-builder.yml preserves appId, productName, artifactName, publish and out/** files including child entry', () => {
  const yml = readYaml('electron-builder.yml')
  assert.equal(yml.appId, 'com.ims.local')
  assert.equal(yml.productName, '货品管理')
  assert.equal(yml.artifactName, '${name}-${version}-${os}-${arch}.${ext}')
  assert.equal(yml.asar, true)
  assert.deepEqual(yml.publish, [{ provider: 'github', owner: 'aitemly', repo: 'ims-desktop' }])
  assert.ok(yml.files.includes('out/**'), 'out/** covers index.js, local-service-child.js and shared chunks/')
  assert.deepEqual(yml.mac.target, ['dmg', 'zip'])
  assert.deepEqual(yml.win.target, ['nsis'])
})

test('package.json keeps version as sole version source, original root commands and lockfile frozen consistency fields', () => {
  const pkg = readJson('package.json')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.main, './out/main/index.js')
  assert.equal(pkg.packageManager, 'pnpm@12.14.0')
  assert.ok(statSync(path.join(rootDir, 'pnpm-lock.yaml')).isFile())
  for (const key of ['dev', 'build', 'start', 'dist:mac', 'dist:win', 'dist:linux', 'test', 'test:ui', 'typecheck']) {
    assert.equal(typeof pkg.scripts[key], 'string', `original script ${key} preserved`)
  }
  // 新增验证与兼容别名脚本均可执行
  for (const key of ['test:utility', 'test:desktop:remote-only', 'test:production-smoke', 'test:release-artifacts', 'test:pure-remote:package', 'test:pure-remote:e2e']) {
    assert.equal(typeof pkg.scripts[key], 'string', `expected script ${key}`)
  }
})

test('build-release workflow keeps publish=never for verification builds, tag-only release with manifest merge and boundary gate', () => {
  const wf = readYaml('.github/workflows/build-release.yml')
  const testSteps = wf.jobs.test.steps.map((s) => s.run).filter(Boolean)
  assert.ok(testSteps.some((r) => r.includes('pnpm run typecheck')))
  assert.ok(testSteps.some((r) => r.includes('pnpm test')))
  assert.ok(testSteps.some((r) => r.includes('pnpm run test:boundaries')), 'release CI includes dependency direction boundary gate')

  const buildSteps = wf.jobs.build.steps.map((s) => s.run).filter(Boolean).join('\n')
  assert.ok(buildSteps.includes('pnpm run build'), 'release builds use standard entry pnpm run build (not variant-only modes)')
  assert.ok(buildSteps.includes('--publish never'), 'verification packages use --publish never (never enter formal update feed)')
  assert.ok(buildSteps.includes('-c.extraMetadata.version="$APP_VERSION"'), 'CI test version injected via extraMetadata without editing package.json')

  const release = wf.jobs.release
  assert.match(release.if, /github\.event_name == 'push'/)
  assert.match(release.if, /refs\/tags\/v/)
  const releaseText = JSON.stringify(release)
  assert.ok(releaseText.includes('merge-update-manifests.mjs'), 'existing update manifest merge script retained')
  assert.equal(wf.jobs['variant-isolation']?.['runs-on'] !== undefined, false, 'variant isolation lives in dedicated workflow without altering release job names')

  const iso = readYaml('.github/workflows/variant-isolation.yml')
  assert.ok(iso.jobs['boundary-and-typecheck'] && iso.jobs['pure-remote-physical-exclusion'], 'variant isolation CI jobs defined')
})

test('electron.vite.config selects the main and local service entries for each build mode', async () => {
  const child = 'src/main/local-process/child-entry.ts'
  const inputsByMode = {
    production: { index: 'src/main/index.ts', 'local-service-child': child },
    'dual-source': { index: 'src/main/entries/dual-source-main.ts', 'local-service-child': child },
    'remote-only': { index: 'src/main/entries/remote-only-main.ts' },
    'no-source': { index: 'src/main/entries/no-source-main.ts' }
  }
  for (const [mode, expected] of Object.entries(inputsByMode)) {
    const { config } = await loadConfigFromFile({ command: 'build', mode }, undefined, rootDir)
    const inputs = config.main.build.rollupOptions.input
    assert.deepEqual(inputs, expected, mode)
    for (const entry of Object.values(inputs)) {
      assert.ok(statSync(path.join(rootDir, entry)).isFile(), entry)
    }
  }
})
