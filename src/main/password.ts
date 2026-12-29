import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 64
const SALT_LENGTH = 16
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const
const HASH_PATTERN = /^scrypt\$v=1\$N=32768\$r=8\$p=1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{86})$/

export const DUMMY_PASSWORD_HASH = `scrypt$v=1$N=32768$r=8$p=1$${Buffer.alloc(SALT_LENGTH).toString('base64url')}$${Buffer.alloc(KEY_LENGTH).toString('base64url')}`

function encode(salt: Buffer, derivedKey: Buffer): string {
  return `scrypt$v=1$N=32768$r=8$p=1$${salt.toString('base64url')}$${derivedKey.toString('base64url')}`
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
}

export function hashPasswordSync(password: string): string {
  const salt = randomBytes(SALT_LENGTH)
  return encode(salt, scryptSync(password, salt, KEY_LENGTH, SCRYPT_OPTIONS))
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH)
  return encode(salt, await derive(password, salt))
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const match = HASH_PATTERN.exec(encoded)
  if (!match) return false
  const salt = Buffer.from(match[1], 'base64url')
  const expected = Buffer.from(match[2], 'base64url')
  if (salt.length !== SALT_LENGTH || expected.length !== KEY_LENGTH) return false
  const actual = await derive(password, salt)
  return timingSafeEqual(actual, expected)
}
