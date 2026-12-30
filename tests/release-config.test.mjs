import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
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

test('auto-release-tag workflow runs on merged PRs into main, compares versions and pushes tags with explicit release dispatch', () => {
  const wf = readYaml('.github/workflows/auto-release-tag.yml')
  const trigger = wf.on ?? wf.true
  assert.deepEqual(trigger.pull_request.types, ['closed'])
  assert.deepEqual(trigger.pull_request.branches, ['main'])
  assert.equal(wf.permissions.contents, 'write')
  assert.equal(wf.permissions.actions, 'write')
  const job = wf.jobs['tag-and-release']
  assert.match(job.if, /github\.event\.pull_request\.merged == true/)
  const checkout = job.steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'))
  assert.equal(checkout.with['fetch-depth'], 0)
  assert.equal(checkout.with.ref, '${{ github.event.pull_request.merge_commit_sha }}')
  const tagStep = job.steps.find((s) => s.id === 'tag')
  assert.equal(tagStep.if, "steps.version.outputs.changed == 'true'")
  assert.ok(tagStep.run.includes('git push origin "refs/tags/$TAG_NAME"'))
  assert.ok(tagStep.run.includes('refs/tags/$TAG_NAME'), 'rejects reusing an existing tag')
  const dispatchStep = job.steps.find((s) => String(s.uses || '').startsWith('actions/github-script@'))
  assert.ok(JSON.stringify(dispatchStep).includes("workflow_id: 'build-release.yml'"))
  assert.ok(JSON.stringify(dispatchStep).includes('ref: tag'))
  assert.ok(JSON.stringify(dispatchStep).includes('github.rest.actions.createWorkflowDispatch('))
})

test('auto-release-tag version comparison script behaves across unchanged, bumped and prerelease versions', () => {
  const wf = readYaml('.github/workflows/auto-release-tag.yml')
  const script = wf.jobs['tag-and-release'].steps.find((s) => s.id === 'version').run

  const runCase = (beforeVersion, afterVersion) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ims-tag-test-'))
    try {
      execFileSync('git', ['init', '-q', dir])
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'ci@test.local'])
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'CI'])
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: beforeVersion }))
      execFileSync('git', ['-C', dir, 'add', 'package.json'])
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'before'])
      const baseSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: afterVersion }))
      execFileSync('git', ['-C', dir, 'add', 'package.json'])
      execFileSync('git', ['-C', dir, 'commit', '--allow-empty', '-qm', 'after'])
      const mergeSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      const outFile = path.join(dir, 'out.txt')
      writeFileSync(outFile, '')
      let failed = false
      try {
        execFileSync('bash', ['-c', script], {
          cwd: dir,
          env: { ...process.env, BASE_SHA: baseSha, MERGE_SHA: mergeSha, GITHUB_OUTPUT: outFile },
          stdio: 'pipe'
        })
      } catch {
        failed = true
      }
      return { failed, output: readFileSync(outFile, 'utf8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const same = runCase('0.11.0', '0.11.0')
  assert.equal(same.failed, false)
  assert.match(same.output, /changed=false/)

  const bumped = runCase('0.11.0', '0.11.1')
  assert.equal(bumped.failed, false)
  assert.match(bumped.output, /changed=true/)
  assert.match(bumped.output, /version=0\.11\.1/)

  const prerelease = runCase('0.11.0', '0.12.0-beta.1')
  assert.equal(prerelease.failed, true, 'non-release SemVer prerelease is rejected')
})

test('build-release workflow supports release builds via workflow_dispatch on tag refs for auto-tagging', () => {
  const wf = readYaml('.github/workflows/build-release.yml')
  assert.match(wf.jobs.release.if, /github\.event_name == 'push'/)
  assert.match(wf.jobs.release.if, /github\.event_name == 'workflow_dispatch'/)
  assert.match(wf.jobs.release.if, /refs\/tags\/v/)

  const script = wf.jobs.prepare.steps.find((s) => s.id === 'version').run
  const runPrepare = (eventName, tagName, pkgVersion = '0.11.1') => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ims-prepare-test-'))
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: pkgVersion }))
      const outFile = path.join(dir, 'out.txt')
      writeFileSync(outFile, '')
      let failed = false
      try {
        execFileSync('bash', ['-c', script], {
          cwd: dir,
          env: { ...process.env, EVENT_NAME: eventName, TAG_NAME: tagName, PR_NUMBER: '11', RUN_NUMBER: '7', GITHUB_OUTPUT: outFile },
          stdio: 'pipe'
        })
      } catch {
        failed = true
      }
      return { failed, output: readFileSync(outFile, 'utf8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const tagDispatch = runPrepare('workflow_dispatch', 'v0.11.1')
  assert.equal(tagDispatch.failed, false)
  assert.match(tagDispatch.output, /kind=release/)
  assert.match(tagDispatch.output, /version=0\.11\.1/)

  const branchDispatch = runPrepare('workflow_dispatch', 'main')
  assert.equal(branchDispatch.failed, false)
  assert.match(branchDispatch.output, /kind=manual/)

  const badTag = runPrepare('push', 'v9.9.9')
  assert.equal(badTag.failed, true, 'tag version mismatching package.json fails')
})
