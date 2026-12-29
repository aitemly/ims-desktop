import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as hostPassword from '../src/main/password.ts'

test('app lock verifies both password creation methods and rejects malformed hashes', async () => {
  const hostHashed = hostPassword.hashPasswordSync('Cross-Check-123')
  assert.equal(await hostPassword.verifyPassword('Cross-Check-123', hostHashed), true)
  assert.equal(await hostPassword.verifyPassword('Wrong-123', hostHashed), false)

  const asyncHashed = await hostPassword.hashPassword('Cross-Check-456')
  assert.equal(await hostPassword.verifyPassword('Cross-Check-456', asyncHashed), true)
  assert.equal(await hostPassword.verifyPassword('Wrong-456', asyncHashed), false)

  assert.equal(await hostPassword.verifyPassword('anything', 'not-a-scrypt-hash'), false)
})
