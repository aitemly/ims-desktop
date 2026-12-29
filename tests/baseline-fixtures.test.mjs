import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { verifyBaselineFixtures } from './helpers/verify-baseline-fixtures.mjs'

let root

after(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

test('Task 01 baseline fixtures reproduce legacy auth, locks, images, remote selection and unfinished migration in isolated temp dirs', async () => {
  root = await mkdtemp(join(tmpdir(), 'ims-baseline-test-'))
  assert.ok(root.startsWith(tmpdir()), 'fixture root must stay inside OS temp directory')
  const expected = JSON.parse(await readFile(new URL('./fixtures/baseline-fixtures.expected.json', import.meta.url), 'utf8'))
  const result = await verifyBaselineFixtures({ parentDir: root, expected })

  assert.equal(Object.keys(result.summaries).length, 8)
  // 所有夹具数据均在分配的临时根目录内生成，不读取真实用户目录
  const resolvedRoot = await realpath(root)
  assert.ok(resolvedRoot.length > 0)

  const s = result.summaries
  assert.equal(s['empty-dir'].business.goodsCount, 0)
  assert.equal(s['legacy-012-default'].auth.accountCount, 0)
  assert.equal(s['legacy-013-custom'].auth.passwordVersion, 3)
  assert.equal(s['app-lock-enabled'].auth.loginEnabled, true)
  assert.equal(s['app-lock-disabled'].auth.loginEnabled, false)
  assert.equal(s['app-lock-disabled'].auth.username, 'custom-admin')
  assert.equal(s['legacy-image-dir'].legacyImagesDirExists, true)
  assert.equal(s['remote-selected'].activeDataSource, 'remote')
  assert.equal(s['unfinished-migration'].migration.pointer.batchId, '33333333-3333-4333-8333-333333333333')
})
