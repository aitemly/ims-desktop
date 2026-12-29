import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as hostPassword from '../src/main/password.ts'
import * as localPassword from '@ims/local-service/password'

test('host app-lock scrypt password module and local-service migration-012 module share identical format and cross-verify', async () => {
  assert.equal(hostPassword.DUMMY_PASSWORD_HASH, localPassword.DUMMY_PASSWORD_HASH)

  const hostHashed = hostPassword.hashPasswordSync('Cross-Check-123')
  assert.equal(await localPassword.verifyPassword('Cross-Check-123', hostHashed), true)
  assert.equal(await localPassword.verifyPassword('Wrong-123', hostHashed), false)

  const pkgHashed = await localPassword.hashPassword('Cross-Check-456')
  assert.equal(await hostPassword.verifyPassword('Cross-Check-456', pkgHashed), true)
  assert.equal(await hostPassword.verifyPassword('Wrong-456', pkgHashed), false)

  assert.equal(await hostPassword.verifyPassword('anything', 'not-a-scrypt-hash'), false)
})
