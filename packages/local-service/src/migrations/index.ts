import type { DatabaseSync } from 'node:sqlite'
import { up as createAppMetadata } from './001-create-app-metadata.ts'
import { up as createGoods } from './002-create-products.ts'
import { up as addGoodsAttributes } from './003-add-product-attributes.ts'
import { up as renameGoods } from './004-rename-goods.ts'
import { up as renameColors } from './005-rename-colors.ts'
import { up as addColorImages } from './006-add-color-images.ts'
import { up as addColorHexSource } from './007-add-color-hex-source.ts'
import { up as addColorNameSource } from './008-add-color-name-source.ts'
import { up as roundMeasurements } from './009-round-measurements.ts'
import { up as addCartonSizes } from './010-add-carton-sizes.ts'
import { up as goodsPackaging } from './011-goods-packaging.ts'
import { up as createAuthUser } from './012-create-auth-user.ts'
import { up as createAppSettings } from './013-create-app-settings.ts'
import { up as migrateAuthToSettings } from './014-auth-to-settings.ts'

interface Migration {
  version: number
  name: string
  up: (database: DatabaseSync) => void
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'create-app-metadata',
    up: createAppMetadata
  },
  {
    version: 2,
    name: 'create-products',
    up: createGoods
  },
  {
    version: 3,
    name: 'add-product-attributes',
    up: addGoodsAttributes
  },
  {
    version: 4,
    name: 'rename-goods',
    up: renameGoods
  },
  {
    version: 5,
    name: 'rename-colors',
    up: renameColors
  },
  {
    version: 6,
    name: 'add-color-images',
    up: addColorImages
  },
  {
    version: 7,
    name: 'add-color-hex-source',
    up: addColorHexSource
  },
  {
    version: 8,
    name: 'add-color-name-source',
    up: addColorNameSource
  },
  {
    version: 9,
    name: 'round-measurements',
    up: roundMeasurements
  },
  {
    version: 10,
    name: 'add-carton-sizes',
    up: addCartonSizes
  },
  {
    version: 11,
    name: 'goods-packaging',
    up: goodsPackaging
  },
  {
    version: 12,
    name: 'create-auth-user',
    up: createAuthUser
  },
  {
    version: 13,
    name: 'create-app-settings',
    up: createAppSettings
  },
  {
    version: 14,
    name: 'auth-to-settings',
    up: migrateAuthToSettings
  }
]

function validateMigrationRegistrations(): void {
  const registeredVersions = new Set<number>()
  let previousVersion = 0

  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version ${migration.version}; versions must be positive integers`)
    }
    if (registeredVersions.has(migration.version)) {
      throw new Error(`Duplicate migration version ${migration.version}`)
    }
    if (migration.version <= previousVersion) {
      throw new Error('Migration versions must be registered in strictly increasing order')
    }

    registeredVersions.add(migration.version)
    previousVersion = migration.version
  }
}

export function runMigrations(database: DatabaseSync): number {
  validateMigrationRegistrations()
  const latestMigrationVersion = migrations[migrations.length - 1]?.version ?? 0

  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)

  const appliedRows = database
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version: number }>
  const appliedVersions = new Set(appliedRows.map((row) => row.version))
  const appliedSchemaVersion = Math.max(0, ...appliedVersions)

  if (appliedSchemaVersion > latestMigrationVersion) {
    throw new Error(
      `Database schema version ${appliedSchemaVersion} is newer than the highest bundled migration ${latestMigrationVersion}`
    )
  }

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue
    }

    database.exec('BEGIN IMMEDIATE')

    try {
      migration.up(database)
      database
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString())
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw new Error(`Migration ${migration.version} (${migration.name}) failed`, { cause: error })
    }
  }

  const result = database
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number }

  return result.version
}
