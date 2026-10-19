# IMS Local Electron + React + SQLite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 初始化一个带安全进程边界、SQLite 迁移基础设施和跨平台打包配置的 IMS Local Electron + React 应用，并在 macOS 上完成真实运行与打包验证。

**Architecture:** electron-vite 分别构建主进程、预加载脚本和 React 渲染进程。主进程在启动和数据库初始化前获取单实例锁，只有持有锁的实例会打开数据库；主进程在创建窗口前同步初始化 `node:sqlite` 数据库并执行迁移。渲染进程只能通过预加载脚本读取运行时版本，不能访问 SQL 或 Node.js。

**Tech Stack:** Node.js 24 LTS、Electron 44.9.0、React 19.3.1、TypeScript 7.0.2、Vite 8.3.4、electron-vite 6.0.0、electron-builder 26.15.3、`node:sqlite`。

## Global Constraints

- 使用 fnm 切换到 Node.js 24 LTS；`.nvmrc` 内容为 `24`，所有 npm 命令通过 Node.js 24 执行。
- 使用 npm 和精确版本依赖，提交 `package-lock.json`。
- 产品名为 `IMS Local`，应用标识为 `com.ims.local`，数据库文件为 `app.getPath('userData')/ims-local.db`。
- SQLite 只使用 Electron 内置 Node.js 的 `node:sqlite`，不得添加 `better-sqlite3`、`sql.js` 或其他原生数据库依赖。
- 窗口必须设置 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；预加载脚本只暴露运行时版本。
- 只创建 `schema_migrations` 和 `app_metadata`，不得创建商品或其他业务表，不得添加数据库业务 IPC。
- macOS 目标为 DMG 和 ZIP，Windows 目标为 NSIS，Linux 目标为 AppImage；不包含签名、公证、自动更新和自定义图标。
- 在当前 arm64 macOS 上实际验证开发运行、生产运行和 DMG/ZIP 生成；Windows/Linux 只验证配置与脚本。
- 项目没有测试体系，本次不新增测试框架；使用类型检查、真实启动、数据库只读检查和构建产物作为验收。
- Git 提交信息只描述改动，不添加 AI 署名或标记。

---

## File Structure

- `package.json`：应用入口、npm 脚本和精确依赖版本。
- `.nvmrc`：声明 Node.js 24。
- `.gitignore`：忽略依赖、构建输出、安装包和本机文件。
- `tsconfig.json`：严格 TypeScript 检查，覆盖配置、主进程、预加载和渲染进程。
- `electron.vite.config.ts`：配置三个 electron-vite 构建目标。
- `src/main/index.ts`：应用生命周期、窗口创建、页面加载和数据库启动/关闭接线。
- `src/main/database.ts`：SQLite 文件、PRAGMA、元数据自检和连接关闭。
- `src/main/migrations/index.ts`：迁移注册、事务执行和版本查询。
- `src/main/migrations/001-create-app-metadata.ts`：创建内部键值元数据表。
- `src/preload/index.ts`：通过 `contextBridge` 暴露只读版本。
- `src/shared/runtime.ts`：预加载与渲染进程共享的版本类型。
- `src/renderer/index.html`：React HTML 入口。
- `src/renderer/src/main.tsx`：React 挂载入口。
- `src/renderer/src/App.tsx`：IMS Local 欢迎页。
- `src/renderer/src/runtime.d.ts`：`window.runtime` 类型声明。
- `src/renderer/src/styles.css`：欢迎页样式。
- `electron-builder.yml`：跨平台安装包配置。
- `README.md`：产品特性、开发、数据库和打包说明。

### Task 1: 最小 Electron + React 应用

**Files:**
- Create: `.nvmrc`
- Create: `.gitignore`
- Create: `package.json`
- Create: `package-lock.json`（由 npm 生成）
- Create: `tsconfig.json`
- Create: `electron.vite.config.ts`
- Create: `src/main/index.ts`
- Create: `src/preload/index.ts`
- Create: `src/shared/runtime.ts`
- Create: `src/renderer/index.html`
- Create: `src/renderer/src/main.tsx`
- Create: `src/renderer/src/App.tsx`
- Create: `src/renderer/src/runtime.d.ts`
- Create: `src/renderer/src/styles.css`

**Interfaces:**
- Consumes: 无既有代码；保留现有 `README.md`，本任务不修改。
- Produces: `window.runtime.versions`，其类型为 `RuntimeVersions`，包含只读 `electron: string`、`chrome: string`、`node: string`；`npm run dev`、`npm run typecheck`、`npm run build`、`npm run start`。

- [ ] **Step 1: 声明 Node.js 版本**

创建 `.nvmrc`：

```text
24
```

- [ ] **Step 2: 创建忽略规则**

创建 `.gitignore`：

```gitignore
node_modules/
out/
release/
dist/
*.log
.DS_Store
```

- [ ] **Step 3: 创建初始 package.json**

创建 `package.json`，依赖版本由下一步 npm 命令写入：

```json
{
  "name": "ims-local",
  "version": "0.1.0",
  "private": true,
  "description": "IMS Local desktop application",
  "main": "./out/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "typecheck": "tsc --noEmit",
    "build": "npm run typecheck && electron-vite build",
    "start": "electron-vite preview"
  }
}
```

- [ ] **Step 4: 安装并锁定依赖**

Run:

```bash
fnm exec --using=24 npm install --save-exact react@19.3.1 react-dom@19.3.1
fnm exec --using=24 npm install --save-dev --save-exact electron@44.9.0 electron-vite@6.0.0 electron-builder@26.15.3 typescript@7.0.2 vite@8.3.4 @vitejs/plugin-react@6.1.2 @types/node@24.19.2 @types/react@19.3.0 @types/react-dom@19.3.0
```

Expected: 两条命令均以 0 退出，生成 `package-lock.json`，`package.json` 中依赖版本不带 `^` 或 `~`。

- [ ] **Step 5: 配置严格 TypeScript 检查**

创建 `tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "useDefineForClassFields": true,
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "types": ["node"],
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true
  },
  "include": ["electron.vite.config.ts", "src/**/*.ts", "src/**/*.tsx", "src/**/*.d.ts"]
}
```

- [ ] **Step 6: 配置 electron-vite 三个构建目标**

创建 `electron.vite.config.ts`：

```typescript
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react()]
  }
})
```

- [ ] **Step 7: 定义预加载与渲染进程共享类型**

创建 `src/shared/runtime.ts`：

```typescript
export interface RuntimeVersions {
  readonly electron: string
  readonly chrome: string
  readonly node: string
}

export interface RuntimeBridge {
  readonly versions: RuntimeVersions
}
```

- [ ] **Step 8: 实现安全的预加载脚本**

创建 `src/preload/index.ts`：

```typescript
import { contextBridge } from 'electron'
import type { RuntimeBridge } from '../shared/runtime'

const runtime: RuntimeBridge = {
  versions: {
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown'
  }
}

contextBridge.exposeInMainWorld('runtime', runtime)
```

- [ ] **Step 9: 实现 Electron 单实例主进程和窗口加载失败处理**

创建 `src/main/index.ts`：

```typescript
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'

app.setName('IMS Local')

const hasSingleInstanceLock = app.requestSingleInstanceLock()

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const developmentUrl = process.env.ELECTRON_RENDERER_URL

  if (developmentUrl) {
    await window.loadURL(developmentUrl)
  } else {
    await window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
  })

  void loadRenderer(mainWindow).catch((error: unknown) => {
    console.error('Failed to load renderer:', error)
    if (!mainWindow.isDestroyed()) {
      mainWindow.destroy()
    }
    app.exit(1)
  })
}

async function startApplication(): Promise<void> {
  await app.whenReady()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    const mainWindow = BrowserWindow.getAllWindows()[0]

    if (!mainWindow) {
      if (app.isReady()) {
        createWindow()
      }
      return
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  void startApplication().catch((error: unknown) => {
    console.error('Failed to start IMS Local:', error)
    app.exit(1)
  })
} else {
  app.quit()
}
```

- [ ] **Step 10: 创建 React HTML 入口**

创建 `src/renderer/index.html`：

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>IMS Local</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

- [ ] **Step 11: 声明 window.runtime 类型**

创建 `src/renderer/src/runtime.d.ts`：

```typescript
import type { RuntimeBridge } from '../../shared/runtime'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
  }
}

export {}
```

- [ ] **Step 12: 实现欢迎页**

创建 `src/renderer/src/App.tsx`：

```tsx
function App() {
  const { electron, chrome, node } = window.runtime.versions

  return (
    <main className="app-shell">
      <section className="welcome-card">
        <span className="eyebrow">INVENTORY MANAGEMENT</span>
        <h1>IMS Local</h1>
        <p className="subtitle">Electron + React + TypeScript</p>
        <p className="description">本地桌面应用已准备就绪。</p>
        <dl className="version-grid">
          <div>
            <dt>Electron</dt>
            <dd>{electron}</dd>
          </div>
          <div>
            <dt>Chromium</dt>
            <dd>{chrome}</dd>
          </div>
          <div>
            <dt>Node.js</dt>
            <dd>{node}</dd>
          </div>
        </dl>
      </section>
    </main>
  )
}

export default App
```

- [ ] **Step 13: 添加欢迎页样式**

创建 `src/renderer/src/styles.css`：

```css
:root {
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #e5edf7;
  background: #0b1220;
  font-synthesis: none;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-width: 320px;
  min-height: 100vh;
}

.app-shell {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 40px;
  background: radial-gradient(circle at top, #1d3454 0, #0b1220 55%);
}

.welcome-card {
  width: min(680px, 100%);
  padding: 48px;
  border: 1px solid #31445f;
  border-radius: 20px;
  background: rgba(15, 25, 42, 0.9);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.3);
}

.eyebrow {
  color: #7dd3fc;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.16em;
}

h1 {
  margin: 16px 0 4px;
  font-size: clamp(40px, 8vw, 64px);
  line-height: 1;
}

.subtitle {
  margin: 16px 0 0;
  color: #a9bad0;
  font-size: 20px;
}

.description {
  margin: 32px 0;
  color: #c7d2e2;
}

.version-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  margin: 0;
}

.version-grid div {
  padding: 16px;
  border-radius: 12px;
  background: #162238;
}

.version-grid dt {
  color: #8fa3bd;
  font-size: 12px;
}

.version-grid dd {
  margin: 8px 0 0;
  color: #f8fafc;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 14px;
  overflow-wrap: anywhere;
}

@media (max-width: 600px) {
  .welcome-card {
    padding: 32px;
  }

  .version-grid {
    grid-template-columns: 1fr;
  }
}
```

- [ ] **Step 14: 挂载 React**

创建 `src/renderer/src/main.tsx`：

```tsx
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'

const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element not found')
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
)
```

- [ ] **Step 15: 验证类型检查和生产构建**

Run:

```bash
fnm exec --using=24 npm run typecheck
fnm exec --using=24 npm run build
```

Expected: 两条命令均以 0 退出；生成 `out/main/index.js`、`out/preload/index.js` 和 `out/renderer/index.html`。

- [ ] **Step 16: 实际启动开发应用**

Run: `fnm exec --using=24 npm run dev`（后台运行，验证后停止）。

Expected: Electron 窗口显示 IMS Local 欢迎页以及 Electron、Chromium、Node.js 版本；终端没有预加载脚本或页面加载错误。

- [ ] **Step 17: 提交最小应用**

```bash
git add .nvmrc .gitignore package.json package-lock.json tsconfig.json electron.vite.config.ts src
git commit -m "feat: initialize Electron React desktop app"
```

### Task 2: SQLite 数据库基础设施

**Files:**
- Create: `src/main/migrations/001-create-app-metadata.ts`
- Create: `src/main/migrations/index.ts`
- Create: `src/main/database.ts`
- Modify: `src/main/index.ts`

**Interfaces:**
- Consumes: Task 1 的 `startApplication(): Promise<void>`、启动失败捕获和 `app.setName('IMS Local')`。
- Produces: `runMigrations(database: DatabaseSync): number`、`initializeDatabase(): DatabaseInfo`、`closeDatabase(): void`；`DatabaseInfo` 包含 `filePath: string` 和 `schemaVersion: number`。

- [ ] **Step 1: 先接入数据库接口并确认检查失败**

将 `src/main/index.ts` 替换为以下目标接线，此时数据库模块尚未创建：

```typescript
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { closeDatabase, initializeDatabase } from './database'

app.setName('IMS Local')

const hasSingleInstanceLock = app.requestSingleInstanceLock()

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const developmentUrl = process.env.ELECTRON_RENDERER_URL

  if (developmentUrl) {
    await window.loadURL(developmentUrl)
  } else {
    await window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
  })

  void loadRenderer(mainWindow).catch((error: unknown) => {
    console.error('Failed to load renderer:', error)
    if (!mainWindow.isDestroyed()) {
      mainWindow.destroy()
    }
    app.exit(1)
  })
}

async function startApplication(): Promise<void> {
  await app.whenReady()
  const databaseInfo = initializeDatabase()
  console.log(`SQLite initialized at ${databaseInfo.filePath} (schema v${databaseInfo.schemaVersion})`)
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    const mainWindow = BrowserWindow.getAllWindows()[0]

    if (!mainWindow) {
      if (app.isReady()) {
        createWindow()
      }
      return
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', () => {
    try {
      closeDatabase()
    } catch (error) {
      console.error('Failed to close SQLite database:', error)
    }
  })

  void startApplication().catch((error: unknown) => {
    console.error('Failed to start IMS Local:', error)
    app.exit(1)
  })
} else {
  app.quit()
}
```

Run: `fnm exec --using=24 npm run typecheck`

Expected: FAIL，TypeScript 报告找不到 `./database` 模块；这证明启动路径已经依赖即将实现的数据库接口。

- [ ] **Step 2: 实现初始元数据迁移**

创建 `src/main/migrations/001-create-app-metadata.ts`：

```typescript
import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
}
```

- [ ] **Step 3: 实现带注册校验和较新版本拒绝的事务化迁移执行器**

创建 `src/main/migrations/index.ts`：

```typescript
import type { DatabaseSync } from 'node:sqlite'
import { up as createAppMetadata } from './001-create-app-metadata'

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
```

- [ ] **Step 4: 实现数据库初始化、读写自检和关闭**

创建 `src/main/database.ts`：

```typescript
import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from './migrations'

export interface DatabaseInfo {
  filePath: string
  schemaVersion: number
}

let openDatabase: DatabaseSync | null = null

export function initializeDatabase(): DatabaseInfo {
  const filePath = join(app.getPath('userData'), 'ims-local.db')
  mkdirSync(dirname(filePath), { recursive: true })

  const database = new DatabaseSync(filePath)

  try {
    database.exec('PRAGMA foreign_keys = ON')
    database.exec('PRAGMA journal_mode = WAL')

    const schemaVersion = runMigrations(database)
    const openedAt = new Date().toISOString()

    database
      .prepare(`
        INSERT INTO app_metadata (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `)
      .run('last_opened_at', openedAt)

    const storedRow = database
      .prepare('SELECT value FROM app_metadata WHERE key = ?')
      .get('last_opened_at') as { value: string } | undefined

    if (storedRow?.value !== openedAt) {
      throw new Error('SQLite read-back verification failed')
    }

    openDatabase = database
    return { filePath, schemaVersion }
  } catch (error) {
    database.close()
    throw error
  }
}

export function closeDatabase(): void {
  if (openDatabase) {
    openDatabase.close()
    openDatabase = null
  }
}
```

- [ ] **Step 5: 验证类型检查和构建**

Run:

```bash
fnm exec --using=24 npm run typecheck
fnm exec --using=24 npm run build
```

Expected: 两条命令均以 0 退出，不再有缺失数据库模块错误。

- [ ] **Step 6: 启动应用并确认 SQLite 初始化**

Run: `fnm exec --using=24 npm run dev`（后台运行，确认日志与窗口后停止）。

Expected: 欢迎页正常显示；终端出现 `SQLite initialized at ... (schema v1)`，路径以 `Library/Application Support/IMS Local/ims-local.db` 结尾；没有迁移或读写自检错误。

- [ ] **Step 7: 用独立 Node.js 进程只读检查数据库**

应用停止后运行：

```bash
fnm exec --using=24 node -e 'const { DatabaseSync } = require("node:sqlite"); const { join } = require("node:path"); const database = new DatabaseSync(join(process.env.HOME, "Library/Application Support/IMS Local/ims-local.db"), { readOnly: true }); console.log(database.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all()); console.log(database.prepare("SELECT value FROM app_metadata WHERE key = ?").get("last_opened_at")); database.close();'
```

Expected: 输出包含 `{ version: 1, name: 'create-app-metadata' }`，以及一个 ISO 格式的 `last_opened_at` 值；进程以 0 退出。

- [ ] **Step 8: 提交 SQLite 基础设施**

```bash
git add src/main
git commit -m "feat: add SQLite database initialization"
```

### Task 3: 跨平台打包、文档与最终验收

**Files:**
- Modify: `package.json`
- Create: `electron-builder.yml`
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 1 的 `out/` 构建结构和 `build` 脚本；Task 2 的启动时数据库初始化。
- Produces: `dist:mac`、`dist:win`、`dist:linux` 脚本；macOS DMG/ZIP、Windows NSIS、Linux AppImage 配置；更新后的使用文档。

- [ ] **Step 1: 添加平台打包脚本**

将 `package.json` 的 `scripts` 更新为以下内容，保留依赖和其他字段不变：

```json
"scripts": {
  "dev": "electron-vite dev",
  "typecheck": "tsc --noEmit",
  "build": "npm run typecheck && electron-vite build",
  "start": "electron-vite preview",
  "dist:mac": "npm run build && electron-builder --mac",
  "dist:win": "npm run build && electron-builder --win",
  "dist:linux": "npm run build && electron-builder --linux"
}
```

- [ ] **Step 2: 配置 electron-builder**

创建 `electron-builder.yml`：

```yaml
appId: com.ims.local
productName: IMS Local
asar: true
directories:
  output: release
files:
  - out/**
mac:
  category: public.app-category.productivity
  target:
    - dmg
    - zip
win:
  target:
    - nsis
linux:
  target:
    - AppImage
nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
```

- [ ] **Step 3: 更新 README**

将 `README.md` 完整更新为：

````markdown
# IMS Local

## Planned Features

- Record product information
- Import and export Excel
- Export PDF

## 技术栈

- Electron + React + TypeScript
- electron-vite
- SQLite（Electron 内置 Node.js 的 `node:sqlite`）
- electron-builder

## 环境要求

- Node.js 24 LTS
- npm
- 推荐使用 fnm 管理 Node.js 版本

## 安装与开发

```bash
fnm use
npm install
npm run dev
```

常用命令：

```bash
npm run typecheck
npm run build
npm run start
```

`build` 会先执行类型检查，再构建主进程、预加载脚本和渲染进程。`start` 使用生产构建启动应用。

应用仅允许一个实例运行。再次启动时，次要进程会退出，主实例会恢复并聚焦已有窗口；渲染页面加载失败时，应用会销毁不可用窗口并以失败状态退出。

## SQLite

应用启动时会在 `app.getPath('userData')/ims-local.db` 创建数据库，启用外键和 WAL，并执行尚未应用的迁移。

macOS 默认路径为：

```text
~/Library/Application Support/IMS Local/ims-local.db
```

当前仅包含迁移记录和应用内部元数据，不包含商品等业务表。数据库初始化失败会阻止应用启动。

迁移注册版本必须为正整数、唯一且严格递增。若数据库已应用的版本高于当前应用内置的最高迁移版本，应用会在执行迁移或写入元数据前拒绝启动。

## 打包

```bash
npm run dist:mac
npm run dist:win
npm run dist:linux
```

- macOS：DMG、ZIP
- Windows：NSIS
- Linux：AppImage

安装包输出到 `release/`。应在目标平台或配置好的 CI 环境构建对应安装包；当前初始化只在 macOS 上验证 DMG 和 ZIP。

本次不包含代码签名和 Apple 公证。未签名、未公证的 macOS 应用可能受到 Gatekeeper 限制，正式分发前需要配置签名与公证。
````

- [ ] **Step 4: 执行最终静态检查和生产构建**

Run:

```bash
fnm exec --using=24 npm run typecheck
fnm exec --using=24 npm run build
```

Expected: 两条命令均以 0 退出。

- [ ] **Step 5: 实际验证生产运行**

Run: `fnm exec --using=24 npm run start`（后台运行，验证后停止）。

Expected: 生产构建启动 Electron，欢迎页与版本信息正常，日志显示 `schema v1`，没有开发服务器依赖或数据库初始化错误。

- [ ] **Step 6: 构建 macOS DMG 和 ZIP**

Run:

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false fnm exec --using=24 npm run dist:mac
ls -lh release/*.dmg release/*.zip
```

Expected: `dist:mac` 先完成类型检查和生产构建，再生成安装包；`ls` 同时列出非空的 DMG 和 ZIP 文件。构建日志不得报告 Windows/Linux 产物已验证。

- [ ] **Step 7: 检查跨平台配置和工作区**

Run:

```bash
fnm exec --using=24 npm run
git diff --check
git status --short
```

Expected: npm 脚本列表包含 `dist:mac`、`dist:win`、`dist:linux`；`git diff --check` 无输出；`out/`、`release/` 和数据库文件未进入 Git 状态。

- [ ] **Step 8: 提交打包配置和文档**

```bash
git add package.json electron-builder.yml README.md
git commit -m "build: add cross-platform desktop packaging"
```
