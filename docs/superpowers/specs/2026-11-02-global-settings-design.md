# IMS Local 全局设置系统与登录开关设计（ADR + FSD）

- 日期：2026-11-02
- 对应任务：`t_509bab52`
- 下游任务：后端 `t_ba4a2ca0`、前端 `t_ee38a5b0`、登录流程重构 `t_f752297c`、端到端验证 `t_985cbb68`
- 前置设计：`docs/superpowers/specs/2026-10-28-single-user-auth-design.md`（本文件在其基础上做**受控替换**，变更点见第 7 章）

本文档冻结数据模型、IPC 契约、前端扩展点、迁移与兼容方案。下游实现不得自行改变第 5 章的通道名、类型形状、错误码和默认值；如需变更，先在本文档记录。

---

## 1. 背景、目标与非目标

### 1.1 目标

1. 建立一套**分节（section）**的全局设置系统，新增设置项时只增加注册表条目和一个前端区块，不需要改表结构、不需要数据迁移。
2. 冻结后端契约：读取全部设置、按节/字段部分更新、设置/更新登录凭据（密码服务端加盐哈希）。
3. 冻结前端结构：右上角常驻齿轮 → 右侧设置抽屉；抽屉内用「设置区块注册表」渲染，当前只有「账户与登录」区块。
4. 调整登录行为：**默认免密码登录**；用户在全局设置中开启密码登录时才设置用户名与密码；开启后才强制鉴权；关闭后恢复免登录。

### 1.2 非目标

- 不引入多用户、角色、权限矩阵、注册、忘记密码、自助重置、账号切换。
- 不引入 HTTP 服务、本地端口、JWT、OAuth、Cookie 会话（原因见 3.2 D4）。
- 不做设置项的审计日志、版本历史、导入导出、云同步。
- 不把登录等同于磁盘加密：能读取 `userData` 目录的人仍可直接读取 SQLite 与图片（威胁边界与前置设计一致）。

---

## 2. 当前状态与假设

以下结论来自本工作树代码（`c934d2e`），不是推测：

| 事实 | 位置 |
|---|---|
| Electron 44 + React 19 + TypeScript + electron-vite；主进程入口 `out/main/index.js` | `package.json`、`electron.vite.config.ts` |
| 数据持久化使用 Node 内置 `node:sqlite`，库文件在 `app.getPath('userData')/ims-local.db`，已开启 WAL 与外键 | `src/main/database.ts:14-47` |
| 迁移器按版本号顺序执行，每个迁移在 `BEGIN IMMEDIATE` 事务中执行并写 `schema_migrations`；当前最高版本 12 | `src/main/migrations/index.ts:104-151` |
| `app_metadata(key TEXT PRIMARY KEY, value TEXT)` 已存在，用于 `last_opened_at`，不适合做设置中心 | `src/main/migrations/001-create-app-metadata.ts` |
| `auth_user` 固定单行 `id = 1`，`username` 有 `CHECK (username = 'admin')` 约束，含 `must_change_password`、`password_version` | `src/main/migrations/012-create-auth-user.ts` |
| 密码为 scrypt（N=32768, r=8, p=1，16B 随机盐，64B 派生密钥），格式自描述 | `src/main/password.ts` |
| 会话只存在主进程内存，按 `event.sender.id` 绑定，靠 `password_version` 失效 | `src/main/auth.ts:43-197` |
| 普通业务 IPC 通过 `protectedHandle` 统一守卫，恒定要求 `authenticated` | `src/main/auth-guard.ts`、`src/main/goods.ts:815-838`、`src/main/goods-transfer.ts:170-197` |
| 图片协议在读取前检查「应用内存在任一完整会话」，否则 401 | `src/main/goods-images.ts:36-37` |
| 渲染层无路由库，靠 React 条件渲染；`AuthGate` 有 `unauthenticated / password-change-required / authenticated` 三态 | `src/renderer/src/components/AuthGate.tsx` |
| 首次登录强制改密页为独立全屏页面 | `src/renderer/src/components/ChangePasswordPage.tsx` |
| 顶栏右侧现只有「本地模式」徽标与「退出登录」按钮 | `src/renderer/src/App.tsx:288-303` |
| 弹窗统一用原生 `<dialog>` + `showModal()`，复用 `.goods-dialog`、`.dialog-header`、`.dialog-body`、`.dialog-footer` 样式 | `src/renderer/src/components/GoodsForm.tsx:360-386`、`styles.css:1324-1383` |
| 测试：`node --test tests/*.test.mjs`（Vite `ssrLoadModule` 加载 TS + 假 Electron）、`electron tests/catalog-ui.electron.cjs`（真实 Electron） | `package.json`、`tests/auth.test.mjs:40-75`、`tests/goods.test.mjs:75` |
| 现有测试断言 schemaVersion = 12、`exposed.keys() = ['runtime','authApi','goodsApi','goodsTransferApi']` | `tests/goods.test.mjs:155-156,739` |

假设（实现时必须保持）：

- A1：应用只有一个可见业务窗口；PDF 导出等隐藏窗口不渲染 React 界面。
- A2：设置数据量很小（个位数到几十个字段），读取开销可忽略，允许每次守卫调用读一次库。
- A3：设置与业务数据同库，现有「备份 `ims-local.db`」的运维方式即可覆盖设置。

---

## 3. 决策摘要（ADR）

| 编号 | 决策 | 理由 | 被否决的方案 |
|---|---|---|---|
| **D1** | 设置存 SQLite 表 `app_settings(section, key, value, updated_at)`，新增迁移 13 | 与 `auth_user` 同库同事务；已有 WAL、迁移器、备份路径；不需要第二套持久化与并发写入协调 | 独立 `settings.json`（多写者竞态、半写风险、与账号状态跨文件不一致）；`app_metadata`（语义是应用元信息，不是用户设置） |
| **D2** | 每行一个「节 + 字段」，值为 JSON 文本；默认值写在代码注册表里，读取时合并，**只存覆盖值** | 字段级 UPSERT，不需要读改写整节；删行即回默认；新增设置项无需迁移 | 每节一行 JSON Blob（部分更新要读改写，存在覆盖丢失风险） |
| **D3** | 服务端注册表（类型/默认值/可写性/敏感度/校验）是唯一权威；未知节或未知字段**拒绝写入**；库中未知行读取时忽略 | 契约严格、错误早暴露；向前兼容降级安装留下的多余行 | 让前端提交任意键值（脏数据、契约漂移）；服务端下发 JSON-Schema 驱动 UI（当前无第二个消费方，收益不足） |
| **D4** | 本次「API」落地为 **IPC 通道**，不引入 HTTP；文档同时给出 REST 语义映射 | 现有架构无 HTTP，前置设计已冻结「不引入 HTTP/JWT」；渲染层不能开端口，引入本地 HTTP 只会扩大攻击面 | 起本地 Express/Fastify（新依赖、端口占用、鉴权中间件、打包复杂度） |
| **D5** | 凭据**不进** `app_settings`，继续留在 `auth_user`；设置接口只暴露 `loginEnabled / username / credentialConfigured` 三个非敏感字段 | 防止通用 PATCH 覆盖哈希；GET 永不返回秘密 | 把 `password_hash` 当普通设置项（通用写接口可改哈希，等于无鉴权） |
| **D6** | 退役 `must_change_password` 与「首次强制改密」流程；迁移 14 重建 `auth_user` 时删除该列 | 新模型里「首次设置密码」发生在设置面板，不存在强制改密状态；避免两套状态源 | 保留标记并同时支持两种流程（状态机爆炸、测试难覆盖） |
| **D7** | 会话模型从三态 `AuthSession` 改为 `AuthState`（含 `loginEnabled` 与 `signedIn`） | 认证门的判断条件变成「是否开启登录 + 是否已登录」，不再需要 `password-change-required` | 保留三态并在外层再叠一个开关（渲染层要处理 6 种组合） |
| **D8** | 守卫改为**策略式**：`loginEnabled=false` 一律放行；`true` 时必须已认证 | 免登录模式就是「不设防」，把判断收在一处，避免 9+5 个通道各写一遍 | 每个 handler 自己判断；或保留恒定认证再在前端跳过 |
| **D9** | 开启登录必须**原子地同时具备凭据并为当前窗口建立会话**；关闭登录清空所有会话 | 避免「刚开启就被踢到登录页」；避免出现 `loginEnabled=true` 但无凭据的中间态 | 两步式（先存凭据再开开关）会产生瞬时不一致与二次登录 |
| **D10** | 凭据更新：`loginEnabled=true` 必须已认证且校验 `currentPassword`；**关闭登录**也必须校验 `currentPassword` 并删除 `auth_user` 行（`auth:disable-login`） | 关闭登录是破坏性操作（删除凭据），要求当前密码确认防止误被他人一键清除；开启登录则 `auth:set-credentials` 必须新密码（不再允许 `settings:update` 直接 `loginEnabled: true`） | 关闭登录不要求旧密码（原 D10）；任何时候都要求旧密码（忘记密码 + 关闭登录时只能改改） |
| **D11** | `settings:update` 全量校验 → 单事务写入 → 提交后推送完整快照；不做乐观锁；凭据路径用 `password_version` 做并发校验 | 单进程单窗口，字段级 UPSERT 已避免覆盖；凭据写入是异步 scrypt，必须防交错 | 全量 PUT 替换（易清空未知字段）；引入 `revision` 乐观锁（复杂度无对应收益） |
| **D12** | 抽屉用原生 `<dialog>` + `showModal()` 实现右侧面板；区块由前端数组注册表驱动；齿轮在顶栏常驻，**登录页不显示** | 复用已有 `dialog` 语义（焦点陷阱、Esc、inert 背景）；登录页显示入口等于绕过鉴权直接改设置 | 自研遮罩 + 手动焦点陷阱；在登录页暴露只读设置入口 |
| **D13** | 升级策略：迁移 14 丢弃「从未个性化」的种子凭据；已个性化账号保留凭据并置 `loginEnabled=true` | 已设置过密码的用户不应被静默降级为免登录；从未改过默认密码的用户本来就没享受保护，去掉摩擦并顺带消除已知默认密码 | 全量置 `false`（对已设密码用户是安全降级）；全量置 `true`（新用户仍被登录拦住，违背需求） |
| **D14** | 新凭据密码 8–128 字符；登录接受 1–128 字符 | 新凭据是用户主动设置的强约束；登录放宽以兼容历史密码 | 登录也强制 8 位（历史账号可能无法登录） |

---

## 4. 数据模型

### 4.1 存储位置与表结构

设置存放在业务库 `ims-local.db`，迁移 13 建表：

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  section    TEXT NOT NULL CHECK (length(section) BETWEEN 1 AND 64),
  key        TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  value      TEXT NOT NULL,          -- JSON 文本，如 true / "system" / 3
  updated_at TEXT NOT NULL,
  PRIMARY KEY (section, key)
);
```

约定：

- `section`、`key` 为小写 `[a-z][a-z0-9-]*`，最长 64；注册表是唯一权威，表上的 `CHECK` 只做兜底。
- `value` 是 JSON 文本，读取时 `JSON.parse`；解析失败按「无覆盖值」处理并记一条不含值的警告日志（不崩溃）。
- 只存**覆盖值**：某字段等于默认值时也可以存，读取结果一致；想回默认就删行。

### 4.2 设置注册表（扩展点，服务端权威）

`src/main/settings/registry.ts` 定义「有哪些节、哪些字段、类型、默认值、可写性、是否敏感、投影来源」：

```ts
import type { DatabaseSync } from 'node:sqlite'
import type { AppSettings } from '../../shared/settings'

export type FieldKind = 'boolean' | 'integer' | 'string' | 'enum' | 'string-array'

export interface SettingsReadContext {
  database: DatabaseSync
  /** 由调用方注入，registry 不直接依赖 auth 表结构 */
  account: { username: string } | undefined
}

export interface StoredField<T> {
  source: 'stored'
  kind: FieldKind
  defaultValue: T
  writable: boolean                    // false = 只读，PATCH 返回 READ_ONLY_FIELD
  exposure: 'public' | 'secret'        // secret = 永不序列化到 IPC（v1 无此类字段，为将来预留）
  parse(value: unknown): T | null      // 返回 null 表示类型/范围非法
  serialize(value: T): string
  deserialize(raw: string): T | null
}

export interface DerivedField<T> {
  source: 'derived'                    // 从其他表/运行时投影，不落 app_settings
  read(context: SettingsReadContext): T
}

export type FieldDefinition<T> = StoredField<T> | DerivedField<T>

/** 编译期保证：注册表的节与字段必须和 AppSettings 完全一致（多一个少一个都编译失败） */
export type SettingsRegistry = {
  readonly [S in keyof AppSettings]: {
    readonly [F in keyof AppSettings[S]]-?: FieldDefinition<AppSettings[S][F]>
  }
}

export function booleanField(defaultValue: boolean, options: { writable?: boolean } = {}): StoredField<boolean> {
  return {
    source: 'stored', kind: 'boolean', defaultValue,
    writable: options.writable ?? true, exposure: 'public',
    parse: (value) => (typeof value === 'boolean' ? value : null),
    serialize: (value) => JSON.stringify(value),
    deserialize: (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw)
        return typeof parsed === 'boolean' ? parsed : null
      } catch {
        return null
      }
    }
  }
}

export const SETTINGS_REGISTRY: SettingsRegistry = {
  auth: {
    loginEnabled: booleanField(false),
    username: { source: 'derived', read: ({ account }) => account?.username ?? null },
    credentialConfigured: { source: 'derived', read: ({ account }) => account !== undefined }
  }
}

/** 运行时遍历用的宽类型视图（逐字段泛型在遍历时不可用） */
export const REGISTRY_ENTRIES = SETTINGS_REGISTRY as unknown as
  Record<string, Record<string, FieldDefinition<unknown>>>
```

规则：

1. **新增设置项不需要数据库迁移**：在 `AppSettings` 与 `SETTINGS_REGISTRY` 加字段并给默认值即可，映射类型会强制两边一致；旧库缺行时读默认值。
2. 新增**节**同理：`AppSettings` 加一节 + 注册表加同名节，编译期就会要求两边的字段集合一致。
3. 只有当「已有安装需要非默认的初始值」时，才追加一条只写数据的 `seed-*` 迁移（参照 4.4 的 014）。
4. 注册表只存在于主进程；渲染层拿到的是**值**，不是 schema。前端控件是手写的（每个设置项本来就需要一个控件，服务端下发 schema 无实际收益）。
5. v1 只注册 `auth` 一节。新增 `ui`、`export` 等节的完整步骤见第 6.6 节。

### 4.3 `auth` 节字段语义

| 字段 | 来源 | 类型 | 默认值 | 可写 | 语义 |
|---|---|---|---|---|---|
| `auth.loginEnabled` | 存储 | boolean | `false` | 是 | 是否要求密码登录。**有效值 = 存储值 AND `credentialConfigured`**（凭据缺失时降级为免登录并记警告，避免自锁死） |
| `auth.username` | 派生（`auth_user.username`） | string \| null | `null` | 否 | 已配置的登录用户名；未配置为 `null` |
| `auth.credentialConfigured` | 派生（`auth_user` 是否有一行） | boolean | `false` | 否 | 是否已设置凭据；决定开启登录时是否需要先内联设置 |

`password_hash`、`password_version`、会话 ID **不得**出现在设置投影、事件负载、日志或前端状态中。

### 4.4 迁移

#### 迁移 13：`013-create-app-settings.ts`

只建 4.1 的表，并在 `src/main/migrations/index.ts` 注册 `{ version: 13, name: 'create-app-settings' }`。

#### 迁移 14：`014-auth-to-settings.ts`

职责：把旧的「强制改密」模型迁移到「登录开关」模型，并重建 `auth_user` 去掉两个历史约束（`CHECK (username = 'admin')` 阻止自定义用户名；`must_change_password` 已退役）。

```ts
export function up(database: DatabaseSync): void {
  const now = new Date().toISOString()

  database.exec(`
    CREATE TABLE auth_user_v2 (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      username         TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 64),
      password_hash    TEXT NOT NULL,
      password_version INTEGER NOT NULL DEFAULT 1 CHECK (password_version > 0),
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
  `)

  // 只保留「用户真正设置过」的凭据：完成过首次改密（must_change_password = 0）。
  database.exec(`
    INSERT INTO auth_user_v2 (id, username, password_hash, password_version, created_at, updated_at)
    SELECT id, username, password_hash, password_version, created_at, updated_at
    FROM auth_user
    WHERE must_change_password = 0;
  `)

  database.exec('DROP TABLE auth_user;')
  database.exec('ALTER TABLE auth_user_v2 RENAME TO auth_user;')

  // 保留了凭据的安装继续要求登录，避免安全降级；新装/从未改密的安装保持默认 false。
  database.prepare(`
    INSERT INTO app_settings (section, key, value, updated_at)
    SELECT 'auth', 'loginEnabled', 'true', ?
    WHERE EXISTS (SELECT 1 FROM auth_user)
  `).run(now)
}
```

已用 `node:sqlite` 实测（本项目工作树脚本）：`must_change_password = 1` 的种子行被删除、`app_settings` 不写入；`must_change_password = 0` 的账号保留并写入 `loginEnabled = 'true'`；`ALTER TABLE ... RENAME` 在迁移事务内可用。

**升级结果矩阵**（发布说明必须写明）：

| 升级前状态 | 升级后 | 用户看到 |
|---|---|---|
| 新装（无库） | 迁移 12 种子行被 014 删除；`loginEnabled` 无行 → `false` | 直接进入应用，设置里可开启密码登录 |
| v12，从未完成首次改密（`must_change_password = 1`） | 种子行删除；免登录 | 直接进入应用；旧默认密码作废 |
| v12，已完成首次改密（`must_change_password = 0`） | 保留用户名/哈希/版本；`loginEnabled = true` | 仍需登录（不会被静默降级），可在设置中关闭 |
| v13（本次发布中途崩溃） | 迁移在事务内回滚，重启重跑 | 与升级前一致 |

**回滚**：迁移 13/14 把 schema 提升到 14，旧构建（内置最高 12）会因「数据库 schema 版本高于内置版本」拒绝启动（`migrations/index.ts:122-126`）。回滚只能停止应用、恢复升级前的 `ims-local.db` 备份，或发布支持 v14 的修复构建；恢复备份会丢失备份之后的业务改动。不得在运行时删除 `auth_user` 或伪造 `schema_migrations`。

### 4.5 读写算法

```ts
// src/main/settings/store.ts
export function readSettings(database: DatabaseSync): AppSettings
export function writeSettings(
  database: DatabaseSync,
  patch: SettingsPatch,
  now?: string
): { settings: AppSettings; changedKeys: string[] }   // changedKeys 形如 ['auth.loginEnabled']
```

- 读：`SELECT section, key, value FROM app_settings` → Map；遍历注册表：`stored` 字段取覆盖值（反序列化失败或缺失则用默认值），`derived` 字段调用 `read()`；只输出注册表中的节和字段，库里的未知行忽略（不删除，便于降级再升级）；`exposure === 'secret'` 的字段永不写入返回值。
- 写：先用注册表**校验整个 patch**（节存在、字段存在、`writable`、`parse` 通过），任一失败则**不写任何行**并返回对应错误；随后 `BEGIN IMMEDIATE` → 逐字段 `UPSERT` → `COMMIT`；返回 `readSettings()` 的完整快照与真正变化的 `changedKeys`（未变化的字段不写、不触发事件）。
- 凭据不经过这里，见 5.5。

---

## 5. 后端契约（IPC，附 REST 语义映射）

### 5.1 为什么是 IPC，以及和 `GET /settings` 的对应关系

任务描述使用 `GET /settings`、`PATCH /settings` 表述语义契约。本应用没有 HTTP 层（前置设计第 1.2 节已冻结），因此实际落地为 IPC 通道，**语义、请求体、响应体、错误码完全一致**，一一映射如下；将来若引入 HTTP 网关，可直接按右列实现，不需要改业务代码。

| 语义 | REST（文档语义 / 未来 HTTP） | 当前实现（IPC） | 认证策略 |
|---|---|---|---|
| 读取全部设置 | `GET /settings` | `settings:get` | `loginEnabled ? 已认证 : 公开` |
| 按节/字段部分更新 | `PATCH /settings` | `settings:update` | 同上 |
| 设置/更新凭据 | `PUT /settings/auth/credentials` | `auth:set-credentials` | `loginEnabled ? 已认证 + currentPassword : 公开` |
| 当前认证状态 | `GET /auth/session` | `auth:get-state` | 公开 |
| 登录 | `POST /auth/login` | `auth:login` | 公开 |
| 退出 | `POST /auth/logout` | `auth:logout` | 公开、幂等 |
| 设置变更推送 | `GET /settings/events`（SSE） | `settings:changed` | 主进程推送 |
| 认证状态推送 | — | `auth:state-changed` | 主进程推送 |

不提供 `PUT /settings` 全量替换：全量替换会把客户端不认识的字段清空，跨版本时必然出错；`PATCH` 已覆盖「按节/字段」需求。

落地补充：`src/preload/index.ts` 在现有 4 个 `exposeInMainWorld`（`runtime`、`authApi`、`goodsApi`、`goodsTransferApi`）**之后追加** `settingsApi`，这样 `tests/goods.test.mjs` 的 key 顺序断言只需在末尾加一项，不产生无意义 diff。

### 5.2 共享类型（`src/shared/`，可复制落地）

`src/shared/api.ts`（新增，统一结果与错误语义）：

```ts
export type ApiErrorCode =
  | 'INVALID_INPUT'        // 类型/范围/必填不合法
  | 'UNKNOWN_SECTION'      // patch 中出现未注册的节
  | 'UNKNOWN_FIELD'        // patch 中出现未注册的字段
  | 'READ_ONLY_FIELD'      // 试图写派生字段（username / credentialConfigured）
  | 'CREDENTIALS_NOT_SET'  // 未设置凭据却要开启登录
  | 'INVALID_CREDENTIALS'  // 登录失败 / currentPassword 错误
  | 'PASSWORD_MISMATCH'    // password !== confirmPassword
  | 'PASSWORD_UNCHANGED'   // 新密码与当前密码相同
  | 'UNAUTHENTICATED'      // 需要登录但本窗口无有效会话
  | 'LOGIN_DISABLED'       // 未开启密码登录时调用登录

export interface ApiFailure {
  ok: false
  error: { code: ApiErrorCode; message: string; path?: string }
}

export type ApiResult<T> = { ok: true; value: T } | ApiFailure
// 兼容旧命名，新代码可继续写 AuthResult<T> / SettingsResult<T>
export type AuthResult<T> = ApiResult<T>
export type SettingsResult<T> = ApiResult<T>
```

`src/shared/settings.ts`（新增）：

```ts
import type { ApiResult } from './api'
import type { AuthState } from './auth'

export const SETTINGS_CHANNELS = {
  get: 'settings:get',
  update: 'settings:update',
  changed: 'settings:changed'
} as const

export interface AuthSettings {
  readonly loginEnabled: boolean          // 有效值（存储值 AND credentialConfigured）
  readonly username: string | null
  readonly credentialConfigured: boolean
}

export interface AppSettings {
  readonly auth: AuthSettings
  // 未来新增：readonly ui: UiSettings; ...
}

/** 可经 PATCH 写入的字段集合；派生字段刻意不在此类型中 */
export interface WritableSettings {
  auth: { loginEnabled: boolean }
}
export type SettingsPatch = { [K in keyof WritableSettings]?: Partial<WritableSettings[K]> }

/** 任何写操作后的统一返回：新快照 + 新认证状态，前端一次替换即可 */
export interface SettingsMutation {
  readonly settings: AppSettings
  readonly auth: AuthState
}

export interface SettingsBridge {
  get(): Promise<ApiResult<AppSettings>>
  update(patch: SettingsPatch): Promise<ApiResult<SettingsMutation>>
  onChanged(listener: (settings: AppSettings) => void): () => void
}
```

`src/shared/auth.ts`（重写，删除 `ChangePasswordRequest`、`AuthSession`、`AuthErrorCode`、`AuthFailure`）：

```ts
import type { ApiResult } from './api'
import type { SettingsMutation } from './settings'

export const AUTH_CHANNELS = {
  getState: 'auth:get-state',
  login: 'auth:login',
  logout: 'auth:logout',
  setCredentials: 'auth:set-credentials',
  disableLogin: 'auth:disable-login',
  stateChanged: 'auth:state-changed'
} as const

/** 不变量：loginEnabled === true 时 username 必为已配置的用户名 */
export type AuthState =
  | { loginEnabled: false }
  | { loginEnabled: true; username: string; signedIn: boolean }

export interface LoginRequest {
  username: string
  password: string
}

export interface SetCredentialsRequest {
  username: string
  /** 省略表示保留现有密码；首次设置时必须提供 */
  password?: string
  confirmPassword?: string
  /** loginEnabled === true 时必填，用于校验身份 */
  currentPassword?: string
  /** true = 同一次操作内开启登录（首次开启的主路径） */
  enableLogin?: boolean
}

export interface DisableLoginRequest {
  currentPassword: string
}

export interface AuthBridge {
  getState(): Promise<AuthState>
  login(input: LoginRequest): Promise<ApiResult<AuthState>>
  logout(): Promise<AuthState>
  setCredentials(input: SetCredentialsRequest): Promise<ApiResult<SettingsMutation>>
  disableLogin(input: DisableLoginRequest): Promise<ApiResult<SettingsMutation>>
  onStateChanged(listener: (state: AuthState) => void): () => void
}
```

> `settings.ts` 与 `auth.ts` 相互只做 `import type`，编译后无运行时依赖，不构成循环。

### 5.3 `settings:get`

无参数，返回完整快照：

```json
{ "ok": true, "value": { "auth": { "loginEnabled": false, "username": null, "credentialConfigured": false } } }
```

已开启登录且已设置凭据：

```json
{ "ok": true, "value": { "auth": { "loginEnabled": true, "username": "alan", "credentialConfigured": true } } }
```

规则：

- 永不返回哈希、密码、`password_version`、会话 ID、数据库行 ID。
- 未注册的节不出现；注册表中 `exposure: 'secret'` 的字段不出现。
- 认证策略：`loginEnabled` 为 `true` 时要求本窗口已认证；未认证时**返回 `ApiFailure`**（`{ ok: false, error: { code: 'UNAUTHENTICATED', message: '登录状态已失效，请重新登录' } }`）并先推送 `auth:state-changed`（见 5.8）。设置类通道统一用返回值表达预期失败，不抛异常（与业务通道的 `protectedHandle` 抛异常风格不同，见 5.9）。

### 5.4 `settings:update`

请求体即 `SettingsPatch`，只允许注册表中 `writable` 的字段：

```json
{ "auth": { "loginEnabled": true } }
```

成功响应（`SettingsMutation`）：

```json
{
  "ok": true,
  "value": {
    "settings": { "auth": { "loginEnabled": true, "username": "alan", "credentialConfigured": true } },
    "auth": { "loginEnabled": true, "username": "alan", "signedIn": true }
  }
}
```

语义与边界：

| 场景 | 结果 |
|---|---|
| `{}` 或所有字段与当前值相同 | 成功，无写入、不发事件，返回当前快照 |
| 未知节 | `UNKNOWN_SECTION`，`path: "ui"` |
| 已注册节中的未知字段 | `UNKNOWN_FIELD`，`path: "auth.rememberMe"` |
| 写 `auth.username` / `auth.credentialConfigured` | `READ_ONLY_FIELD`，`path: "auth.username"` |
| `loginEnabled` 非布尔 | `INVALID_INPUT`，`path: "auth.loginEnabled"` |
| `loginEnabled: true` 但 `credentialConfigured = false` | `CREDENTIALS_NOT_SET`，message `请先设置登录用户名和密码`，`path: "auth.loginEnabled"` |
| `loginEnabled: true`（当前免登录） | `INVALID_INPUT`，message `开启密码登录前请重新设置新密码`，`path: "auth.loginEnabled"`（必须通过auth:set-credentials` + `enableLogin: true` 代替） |
| `loginEnabled: false`（当前已开启登录） | `INVALID_INPUT`，message `请输入当前密码`，`path: "auth.loginEnabled"`（走 `auth:disable-login` 代替） |
| 一次 patch 多个字段，其中一个非法 | 全部不生效（先校验后写入） |

### 5.5 `auth:set-credentials`

请求（修改凭据时 `password` / `confirmPassword` 可省略，表示只改用户名；首次设置时必填）：

```json
{
  "username": "alan",
  "password": "<新密码，省略则保留现有密码>",
  "confirmPassword": "<新密码，省略则保留现有密码>",
  "currentPassword": "<当前密码，loginEnabled=true 时必填>",
  "enableLogin": true
}
```

成功响应同样是 `SettingsMutation`（开启时 `loginEnabled: true, signedIn: true`）。

校验顺序与规则（主进程权威，前端只做同样提示）：

1. `username`：必须是字符串，`trim()` 后按 **Unicode 码点**计 1–64 个字符（`Array.from(trimmed).length`，与 SQLite `length()` 一致），不得含控制字符（`\u0000-\u001f`、`\u007f`）；存储 trim 后的值；区分大小写。
2. `password`：存在时必须是字符串，`length` 8–128（UTF-16 长度，与现有 `change-password` 规则一致；允许空格与 Unicode）。
3. `password` 存在时，`confirmPassword` 必须等于它，否则 `PASSWORD_MISMATCH`，`path: "confirmPassword"`。
4. 首次设置（当前无 `auth_user` 行）时 `password` 必填，缺失 → `INVALID_INPUT`，`path: "password"`。
5. `loginEnabled === true` 时：
   - 必须已认证，否则 `UNAUTHENTICATED`；
   - `currentPassword` 必填，缺失 → `INVALID_INPUT`（`path: "currentPassword"`）；
   - 校验失败 → `INVALID_CREDENTIALS`，message `当前密码错误`，`path: "currentPassword"`，**不注销当前会话**；
   - 仅在提交了新密码、且新密码与 `currentPassword` 相同时 → `PASSWORD_UNCHANGED`，`path: "password"`（只改用户名不受此限制）。
6. `loginEnabled === false` 时：不要求 `currentPassword`，传了也忽略。但从免登录开启时必须提供新密码（`enableLogin === true && password === undefined` → `INVALID_INPUT`，`path: "password"`），不能静静重设凭据而非静用历史。
7. `enableLogin === true`：同一次事务内同时把 `auth.loginEnabled` 置为 `true`，并为当前窗口建立会话；`enableLogin` 缺省为 `false`。写入时把存储值规范化为「本次操作后的有效值」：原有效值 `true` 且未显式关闭 → 仍写 `true`；否则写 `enableLogin ?? false`。避免「只改密码」意外把已开启的登录关掉。
8. 成功写入：若有新密码则重新生成随机盐与 scrypt 哈希；`password_version = password_version + 1`（改用户名或改密码都递增，保证其他窗口会话失效）；`updated_at = now`；撤销**其他**窗口会话；当前窗口若原本已认证，则用新版本重建会话，否则保持未登录（`enableLogin: true` 时除外）。
9. 若用户名与密码都未实际变化：不写 `auth_user`、不递增版本；仍按第 7 条处理 `enableLogin` 与 `loginEnabled` 写入，并返回当前快照（幂等）。

错误码映射：

| 场景 | code | path |
|---|---|---|
| 用户名空/超长/含控制字符 | `INVALID_INPUT` | `username` |
| 密码长度不在 8–128 | `INVALID_INPUT` | `password` |
| 首次设置缺密码 | `INVALID_INPUT` | `password` |
| 两次密码不一致 | `PASSWORD_MISMATCH` | `confirmPassword` |
| 提交的新密码与当前密码相同 | `PASSWORD_UNCHANGED` | `password` |
| 开启状态下缺 `currentPassword` | `INVALID_INPUT` | `currentPassword` |
| 开启状态下 `currentPassword` 错误 | `INVALID_CREDENTIALS` | `currentPassword` |
| 开启状态下无会话 | `UNAUTHENTICATED` | — |
| 同一凭据被并发修改（版本冲突） | `UNAUTHENTICATED`（message `登录状态已失效，请重新登录`） | — |

并发要求：`await hashPassword()` **必须在事务之外**完成；随后 `BEGIN IMMEDIATE` → 重读 `auth_user` → 比对进入时的 `password_version` → `UPDATE ... WHERE id = 1 AND password_version = ?` → `COMMIT`；服务内用串行队列（Promise 链）串行化所有凭据写操作，禁止用旧快照覆盖新版本。

### 5.5b `auth:disable-login`

请求：

```json
{ "currentPassword": "<当前密码>" }
```

成功响应：`SettingsMutation`（`loginEnabled: false`，`username: null`，`credentialConfigured: false`）。

规则：

1. `loginEnabled === false` 时返回 `LOGIN_DISABLED`（message `密码登录未开启`）。
2. 必须已认证（`settingsAccessFailure`），否则 `UNAUTHENTICATED`。
3. `currentPassword` 必填，缺失或空INVALID_INPUT`，`path: "currentPassword"`。
4. 校验失败 → `INVALID_CREDENTIALS`，message `当前密码错误`，`path: "currentPassword"`。
5. 同一 `BEGIN IMMEDIATE` 事务内：写 `app_settings.loginEnabled` 置 `false`；`DELETE FROM auth_user WHERE id = 1 AND password_version = ?`（乐观锁，版本变化则 ROLLBACK）；`COMMIT`。
6. 事务成功后：清空全部会话（`clearSessions()`）；推送 `settings:changed` → `auth:state-changed`。

错误码映射：

| 场景 | code | path |
|---|---|---|
| 登录未开启 | `LOGIN_DISABLED` | — |
| 未会话 | `UNAUTHENTICATED` | — |
| 缺 `currentPassword` | `INVALID_INPUT` | `currentPassword` |
| `currentPassword` 错误 | `INVALID_CREDENTIALS` | `currentPassword` |
| 同一凭据被并发修改（版本冲突） | `UNAUTHENTICATED`（message `登录状态已失效，请重新登录`） | — |

并发要求：与 `auth:set-credentials` 共享 `credentialQueue` 串行队列，确保不与凭据写交错。

### 5.6 `auth:login`

```json
{ "username": "alan", "password": "<密码>" }
```

成功：`{ "ok": true, "value": { "loginEnabled": true, "username": "alan", "signedIn": true } }`

规则：

- `loginEnabled === false` 时返回 `LOGIN_DISABLED`（message `密码登录未开启`）——正常 UI 不会走到这里，用于防御异常调用。
- 用户名按 `trim()` 后精确比较；密码不 trim、不改大小写；长度 1–128（兼容历史密码）。
- 未配置凭据或用户名不匹配或密码错误，统一返回 `INVALID_CREDENTIALS` / `用户名或密码错误`，且仍对一个固定 dummy 哈希执行 scrypt，避免账号存在性时序差异（沿用 `DUMMY_PASSWORD_HASH`）。
- 成功后在 `Map<webContentsId, SessionRecord>` 建立会话（`passwordVersion` 绑定），推送 `auth:state-changed`，返回 `AuthState`。

### 5.7 `auth:logout` / `auth:get-state`

- `auth:logout`：无参数，删除当前 `webContents` 会话，幂等，始终返回 `AuthState`；`loginEnabled === false` 时同样返回 `{ loginEnabled: false }`。
- `auth:get-state`：无参数，公开。返回
  - `{ loginEnabled: false }`；或
  - `{ loginEnabled: true, username: "<已配置用户名>", signedIn: <本窗口是否有有效会话> }`。

### 5.8 事件与推送顺序

- `settings:changed`：负载为完整 `AppSettings` 快照（不做增量）。任何真正改变设置值（含派生字段，如 `username`）的写入后推送，包括由 `auth:set-credentials` 引起的 `credentialConfigured` 变化。
- `auth:state-changed`：负载为完整 `AuthState`，**按接收窗口分别计算**（`signedIn` 是每个窗口自己的会话状态）。触发点：登录、退出、凭据更新、开启/关闭登录、守卫发现会话失效、其他窗口改密导致本窗口会话被撤销。
- 接收范围：窗口列表由 `BrowserWindow.getAllWindows().map(w => w.webContents)` 提供（测试注入假实现）。`auth:state-changed` 发给全部未销毁窗口；`settings:changed` 只发给「当前有权访问设置」的窗口——`loginEnabled = false` 时全部，`true` 时仅已认证会话的窗口，避免把设置快照推给登录页。
- 同一操作同时影响两者时，**先发 `settings:changed`，再发 `auth:state-changed`**，保证渲染层处理认证切换时看到的设置已是最新。

### 5.9 守卫与资源保护

```ts
// src/main/auth-guard.ts
export function protectedHandle(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    getActiveAuthService().requireAccess(event.sender)   // 策略式：loginEnabled=false 直接放行
    return handler(event, ...args)
  })
}
```

```ts
// src/main/auth.ts
requireAccess(sender: WebContents): void {              // 业务通道（goods/goods-transfer）
  if (!this.isLoginEnabled()) return
  if (this.hasValidSession(sender)) return
  this.notify(sender, this.getAuthState(sender))        // 先推送最新 AuthState
  throw new Error('UNAUTHENTICATED: 登录状态已失效，请重新登录')
}

settingsAccessFailure(sender: WebContents): ApiFailure | null {   // 设置类通道：返回失败而不是抛异常
  if (!this.isLoginEnabled() || this.hasValidSession(sender)) return null
  this.notify(sender, this.getAuthState(sender))
  return { ok: false, error: { code: 'UNAUTHENTICATED', message: '登录状态已失效，请重新登录' } }
}

isAccessAllowed(): boolean {                             // 供图片协议使用：应用内是否存在任一有效会话
  if (!this.isLoginEnabled()) return true
  return [...this.sessions.keys()].some((id) => {
    const sender = this.sessions.get(id)?.sender
    return sender !== undefined && this.hasValidSession(sender)
  })
}

hasValidSession(sender: WebContents): boolean {
  const managed = this.sessions.get(sender.id)
  const account = this.readAccount()
  return managed !== undefined && account !== undefined && managed.record.passwordVersion === account.password_version
}
```

- `isLoginEnabled()` 每次调用实时读 `readSettings(db).auth.loginEnabled`（单行查询，微秒级），不做缓存，避免设置写入后策略滞后。
- 图片协议 `handleGoodsImageProtocol` 的检查由 `hasAuthenticatedSession()` 改为 `isAccessAllowed()`；其余路径校验、路径穿越防护不变。
- `protectedHandle` 继续用于 `goods:*` 9 个与 `goods-transfer:*` 5 个通道（抛异常风格，保持现有导入导出结果包装语义）。
- `settings:get`、`settings:update`、`auth:set-credentials` **不走 `protectedHandle`**：它们自行调用 `settingsAccessFailure(sender)` 并把结果作为 `ApiFailure` 返回，符合 5.3/5.5 的返回约定。
- 守卫失败**不得**产生数据库写入、文件对话框、导入导出或删除等副作用。

### 5.10 模块依赖、事务边界与抗循环

```
shared/api.ts ← shared/auth.ts ⇄(import type) shared/settings.ts
                     ↑
                main/auth.ts ──read/write──▶ main/settings/store.ts ──▶ main/settings/registry.ts
                     ↑                                    ↑
                     └────── main/settings/index.ts ──────┘   （注册 IPC、编排 loginEnabled 副作用与广播）
```

- `main/auth.ts` 依赖 `store`（读 `loginEnabled`；在凭据事务内写 `app_settings`），**不依赖** `settings/index.ts`。
- `settings/index.ts` 是唯一同时认识两者并做编排的地方：`settings:update` 的开关副作用、事件推送、`SettingsMutation` 组装都在这里。
- `settings:update` 自身只需一次写入：`BEGIN IMMEDIATE` → `applySettingsPatch` → `COMMIT`。
- `auth:set-credentials`（尤其 `enableLogin: true`）必须把「写 `auth_user`」与「写 `app_settings.loginEnabled`」放进**同一个** `BEGIN IMMEDIATE` 事务，因此：
  - `store.ts` 提供两个层次：`writeSettings()`（自带事务，供纯设置写入）与 `applySettingsPatch(database, patch, now)` / `setStoredValue(...)`（不带事务，供凭据事务内复用）。禁止在已开启的事务里调用 `writeSettings()`（SQLite 不支持嵌套 `BEGIN`）。
  - `hashPassword()` 在事务外 `await` 完成后才能 `BEGIN`。
- `registry.ts` 只依赖 `node:sqlite` 类型与 `shared/settings.ts`，不 import auth 或 Electron。
- 迁移文件只依赖 `node:sqlite` 与 `password.ts`（沿用现有约定），不 import settings 模块。

---

## 6. 前端结构与扩展点

### 6.1 组件树

```
App
└── AuthGate                                  // 拥有 AuthState
    ├── 加载中 / 启动失败                      // 保留现有全页状态
    ├── loginEnabled && !signedIn → LoginPage  // 用户名来自 AuthState.username 预填
    └── 其他 → GoodsWorkspace(onLogout)        // 认证态经 useAuthState() 读取，不新增 props
          └── SettingsProvider
                ├── <div className="app-shell">
                │     <header className="topbar">
                │        …「本地模式」徽标
                │        <button className="icon-button settings-trigger" aria-label="打开全局设置" />   ← 齿轮，常驻
                │        {auth.loginEnabled && <button>退出登录</button>}   // 能渲染工作区时 signedIn 必为 true
                │     </header>
                │     …原有内容
                └── <SettingsDrawer open onClose />          // 原生 <dialog>，右侧抽屉
                      ├── header：标题「全局设置」+ 关闭按钮
                      ├── nav（≥2 个区块时显示）
                      └── body：SETTINGS_SECTIONS.map(section => <section.Component />)
```

调用约定（保证后端契约改造与前端区块并行时不互相踩踏）：

- `AuthGate` 的 render-prop **签名保持不变**：`children: (onLogout: () => Promise<void>) => ReactNode`，`App.tsx` 无需为此改动。
- `AuthGate` 额外导出 `useAuthState(): { auth: AuthState; applyState(next: AuthState): void }`（内部用 `AuthStateContext` 提供），供 `GoodsWorkspace`、顶栏与设置区块读取认证态；设置写入后用 `applyState(result.value.auth)` 立即同步。
- `LoginPage` 改为接收 `username: string`（来自 `AuthState.username`）用于预填，`onState(session: AuthState)` 替换旧的 `onSession`。
- 删除 `ChangePasswordPage.tsx`；其校验逻辑迁到 `settings/validate-credentials.ts` 并补单测。

文件：

| 文件 | 职责 |
|---|---|
| `src/renderer/src/components/settings/registry.ts` | `SettingsSection` 类型与 `SETTINGS_SECTIONS` 数组（扩展点） |
| `src/renderer/src/components/settings/SettingsProvider.tsx` | `settings` 快照、加载/错误状态、`update()`、`setCredentials()`、订阅 `onChanged` |
| `src/renderer/src/components/settings/SettingsDrawer.tsx` | `<dialog>` 抽屉、导航、渲染区块 |
| `src/renderer/src/components/settings/AccountLoginSection.tsx` | 「账户与登录」区块（开关 + 凭据表单） |
| `src/renderer/src/components/settings/ToggleSwitch.tsx` | `role="switch"` 开关原子组件 |
| `src/renderer/src/components/settings/validate-credentials.ts` | 纯函数校验（供表单即时提示与单测） |

### 6.2 区块注册表（前端扩展点）

```ts
// src/renderer/src/components/settings/registry.ts
import type { ComponentType } from 'react'
import type { AppSettings } from '../../../../shared/settings'
import type { AuthState } from '../../../../shared/auth'
import type { IconName } from '../Icon'          // Icon.tsx 需把现有 type IconName 改为 export
import { AccountLoginSection } from './AccountLoginSection'

export interface SettingsSectionContext {
  settings: AppSettings
  auth: AuthState
}

export interface SettingsSection {
  id: string                                   // 'account'
  title: string                                // '账户与登录'
  description?: string
  icon?: IconName
  order: number                                // 升序渲染
  visible?: (context: SettingsSectionContext) => boolean
  Component: ComponentType                    // 无 props；内部用 useSettings()/useAuthState()
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: 'account',
    title: '账户与登录',
    description: '控制本机是否需要用户名和密码才能进入应用。',
    icon: 'settings',
    order: 100,
    Component: AccountLoginSection
  }
]
```

约束：

- 抽屉只依赖这个数组与 `order`，新增区块不需要改 `SettingsDrawer`、`App.tsx` 或 `AuthGate`。
- 区块内部自行发起请求、自行处理 loading/error；抽屉不感知具体字段。
- 只有 1 个区块时不渲染左侧导航；≥2 个时渲染导航（用 `aria-current="true"` 标记当前项）。
- 页面级扩展：任何新增页面都能在顶栏放同一个触发器（`useSettingsPanel()` 提供的 `open()`），因此「右上角齿轮 + 抽屉」可以复用到后续页面，而不用把入口绑死在货品页。

### 6.3 `SettingsProvider`

```ts
interface SettingsContextValue {
  settings: AppSettings | null
  loading: boolean
  loadError: string | null
  refresh(): Promise<void>
  update(patch: SettingsPatch): Promise<ApiResult<SettingsMutation>>
  setCredentials(input: SetCredentialsRequest): Promise<ApiResult<SettingsMutation>>
}
```

- 挂载即 `settingsApi.get()`；同时订阅 `settingsApi.onChanged`，收到事件直接替换完整快照。
- 写操作**不做乐观更新**：提交期间控件 `disabled` + `aria-busy`，用响应里的 `settings` 与 `auth` 替换本地状态；服务端是唯一事实来源。
- 收到 `UNAUTHENTICATED`：关闭抽屉（由 AuthGate 的状态推送切到登录页），不改本地设置。
- 传输层 reject（IPC 异常）：区块显示「操作失败，请重试」，`console.error` 只输出错误本身，**不输出请求体**。

### 6.4 抽屉交互与可访问性

- 原生 `<dialog>` + `showModal()`：自带焦点陷阱、Esc 关闭（`onCancel` 里 `preventDefault()` 后走 `onClose`）、背景 inert。
- 右侧布局靠 CSS（`margin: 0 0 0 auto; height: 100dvh; width: min(420px, 100vw)`），`::backdrop` 半透明模糊。
- 打开后焦点落在第一个可交互元素；关闭后焦点自动回到齿轮按钮（原生行为）。
- `aria-labelledby="settings-title"`；标题 `<h2 id="settings-title">全局设置</h2>`；关闭按钮 `aria-label="关闭设置"`。
- 打开状态下若 `loginEnabled` 由其他来源变为 `true`（本应用单窗口，理论上不会发生），不关闭抽屉，由 AuthGate 的整页切换兜底。
- **登录页不渲染齿轮**：登录页上能改设置等于绕过鉴权（D12）。

### 6.5 「账户与登录」区块

#### 6.5.1 状态矩阵

| `loginEnabled` | `credentialConfigured` | 内容 |
|---|---|---|
| `false` | `false` | 开关关；说明「开启后，进入应用需要用户名和密码」；无凭据操作入口 |
| `false` | `true` | 开关关；显示「当前账户：`{username}`」；提供「修改用户名或密码」（不要求当前密码） |
| `true` | `true` | 开关开；显示「当前账户：`{username}`」；提供「修改用户名或密码」（要求当前密码） |

#### 6.5.2 交互流程

1. **开启（首次，无凭据）**：点击开关 → 就地展开内联表单（用户名预填 `admin`、密码、确认密码，三者必填）→「保存并开启」→ `setCredentials({ username, password, confirmPassword, enableLogin: true })` → 成功后开关为开、表单收起、显示 `已开启密码登录`。
2. **开启（已有凭据）**：点击开关 → 就地展开内联表单（用户名只读、密码、确认密码必填）→「保存并开启」→ `setCredentials({ username, password, confirmPassword, enableLogin: true })` → 成功后开关为开、表单收起、显示 `已开启密码登录`。**必须重设密码**：不再允许 `settings:update` 直接 `loginEnabled: true`，必须通过避免静旧密码重新启用」的安全隐患。
3. **关闭**：点击开关 → 就地展开确认条「关闭后将删除当前登录账户与密码，任何能打开本应用的人都可以直接使用。」+ 当前密码输入框 →「确认关闭」→ `disableLogin({ currentPassword })`；取消则复原开关。成功后显示 `已关闭密码登录，并删除登录账户与密码`。
4. **修改凭据（已开启）**：展开表单（当前密码必填 + 用户名 + 新密码 + 确认密码；新密码留空表示只改用户名）→「保存修改」→ `setCredentials({ currentPassword, username, password?, confirmPassword? })`。
5. **修改凭据（未开启）**：表单无当前密码字段；新密码留空表示只改用户名；保存后提示「已保存，下次开启登录时生效」。
6. 所有提交：按钮进入 `disabled` + `aria-busy`；成功后清空所有密码框；失败保留用户名、清空密码。
7. 表单即时校验用 `validate-credentials.ts`，与主进程同规则、同文案；提交被拒时按 `error.path` 定位字段（`currentPassword` / `password` / `confirmPassword` / `username`），无 `path` 的错误显示在表单顶部。

#### 6.5.3 文案（避免实现时各写一套）

| 位置 | 文案 |
|---|---|
| 区块标题 / 描述 | `账户与登录` / `开启后，进入应用需要输入用户名和密码。` |
| 开关标签 | `密码登录` |
| 未开启说明 | `当前无需登录，任何能打开本应用的人都可以使用。` |
| 开启后提示 | `已开启密码登录，下次打开应用时需要登录。` |
| 首次开启表单标题 | `设置登录账户` |
| 修改表单标题 | `修改登录账户` |
| 密码留空提示 | `留空则不修改密码` |
| 关闭确认 | `关闭后，任何能打开本应用的人都可以直接使用。` / 按钮`确认关闭`、`取消` |
| 提交按钮 | `保存并开启` / `保存修改` |
| 登录页错误 | 沿用现有统一文案 `用户名或密码错误` |

### 6.6 新增一个设置区块的完整步骤（扩展演练，以 `ui` 为例）

1. **服务端**：在 `SETTINGS_REGISTRY` 增加 `ui` 节与字段（例如 `catalogViewMode`，`kind: 'enum'`，默认 `'table'`）；如需被 `PATCH` 写，加入 `WritableSettings` 类型。
2. **共享类型**：`AppSettings` 增加 `readonly ui: UiSettings`。
3. **测试**：`tests/settings.test.mjs` 增加默认值、读写、非法值用例。
4. **前端**：新建 `components/settings/UiPreferencesSection.tsx`，在 `SETTINGS_SECTIONS` 增加一条（`order: 200`）。
5. **完成**：不需要迁移、不需要改 `SettingsDrawer`、`App.tsx`、`preload`。

> v1 只注册 `auth` 一节，`ui` 仅作为上述步骤的示例，不在本次范围。

### 6.7 样式与图标

- `Icon.tsx`：① 把现有 `type IconName` 改为 `export type IconName`（注册表需要引用）；② 增加 `'settings'` 键（齿轮）。路径取 Feather/Lucide 的 `settings`（外圈齿形 + 中心圆），沿用 `viewBox="0 0 24 24"`、`fill="none"`、`strokeWidth="1.7"`；不要手绘近似图形。
- `styles.css` 新增：`.settings-trigger`（复用 `.icon-button`，可加 `margin-left: 4px`）、`.settings-drawer`、`.settings-drawer::backdrop`、`.settings-drawer-header`、`.settings-drawer-body`、`.settings-section`、`.settings-row`、`.settings-row-text`、`.toggle-switch`、`.settings-form`、`.settings-confirm`，全部使用现有 CSS 变量（`--surface`、`--border`、`--text-muted`、`--accent`、`--dialog-shadow`、`--backdrop`）。
- 抽屉宽度 `min(420px, 100vw)`，`inset-block: 0; inset-inline-end: 0; margin: 0 0 0 auto; height: 100dvh; max-height: 100dvh; border-radius: 0; border-left: 1px solid var(--border)`；窗口缩到 800×500 时内容区可滚动（覆盖现有视口回归测试场景）。
- 不新增依赖、不引入 UI 库。

---

## 7. 登录行为规格与变更点

### 7.1 新行为（权威描述）

| 状态 | 进入应用 | 受保护 IPC / 图片 | 顶栏 |
|---|---|---|---|
| `loginEnabled = false` | 直接进入工作区 | 全部放行 | 齿轮 + 本地模式徽标；无退出按钮 |
| `loginEnabled = true`，未登录 | 登录页 | 拒绝（`UNAUTHENTICATED` + 推送状态） | 无顶栏 |
| `loginEnabled = true`，已登录 | 直接进入工作区 | 放行 | 齿轮 + 本地模式徽标 + 退出登录 |

会话：仅主进程内存，按 `webContents.id` 绑定，应用重启即失效。关闭登录时清空所有会话。

### 7.2 相对现有「首次进入设置密码」逻辑的变更点

| # | 现有行为 | 新行为 | 影响 |
|---|---|---|---|
| 1 | 迁移 12 写入 `admin` + 默认密码，`must_change_password = 1` | 迁移 14 删除未个性化的种子行，并重建表去掉 `must_change_password` 与 `username='admin'` 约束 | `012` 保留不改；新增 `014` |
| 2 | 每次启动必须登录 | 仅 `loginEnabled = true` 时要求登录 | `AuthGate`、`auth-guard.ts`、`goods-images.ts` |
| 3 | 首次登录后强制改密页，不完成不能进入 | 无强制改密；凭据在设置面板设置/修改 | 删除 `ChangePasswordPage.tsx` 及其测试 |
| 4 | 默认密码可直接登录 | 不存在默认密码；凭据由用户设置（8–128 位） | `auth.ts`、`tests/auth.test.mjs` |
| 5 | `AuthSession` 三态（含 `password-change-required`） | `AuthState` 两态 + `signedIn` + `username` | `shared/auth.ts`、`AuthGate.tsx`、`LoginPage.tsx` |
| 6 | `auth:change-password` | `auth:set-credentials`（可改用户名，可顺带开启登录） | `shared/auth.ts`、`preload/index.ts`、`auth.ts` |
| 7 | 守卫恒定要求 `authenticated` | 策略式守卫（开关决定） | `auth-guard.ts`、全部业务通道行为 |
| 8 | 顶栏「退出登录」常驻 | 仅 `loginEnabled && signedIn` 显示；新增常驻齿轮 | `App.tsx` |
| 9 | 改密保留当前会话、撤销其他会话 | 凭据更新：`password_version + 1`，保留当前已登录会话、撤销其他；`enableLogin` 时为当前窗口建立会话 | `auth.ts` |
| 10 | 图片协议要求「应用内存在任一已认证会话」 | 改为 `isAccessAllowed()`：未开启登录时放行，开启时要求存在会话 | `goods-images.ts` |

### 7.3 边界场景（实现与测试都必须覆盖）

| 场景 | 期望 |
|---|---|
| 全新安装首次启动 | 无登录页、无强制改密页，直接工作区；齿轮可见 |
| 未设置凭据就尝试 `loginEnabled: true` | `CREDENTIALS_NOT_SET`，开关回到关 |
| 开启登录的那一次请求 | 当前窗口保持在工作区（`signedIn: true`），不闪登录页 |
| 已有凭据时重新开启登录 | 必须重设密码（见 6.5.2 第 2 条）；`settings:update` 直接 `loginEnabled: true` 被拦截返回 `INVALID_INPUT` |
| 开启后重启应用 | 显示登录页；用户名已预填；密码错误统一报错；正确则进入 |
| 关闭登录 | 必须当前密码后关闭，立即免登录；`auth_user` 行被删除；全部会话清空；退出按钮消失 |
| 关闭后忘记密码 | 可在设置中直接设置新凭据，再开启 |
| 修改密码 | 旧密码立刻失效；当前窗口保持登录；其他窗口被登出 |
| 会话被撤销（如另一窗口改密） | 守卫推送 `auth:state-changed`，AuthGate 切到登录页，工作区卸载 |
| 数据库里 `loginEnabled=true` 但凭据行被手工删除 | 有效值降级为 `false`（免登录），主进程记警告日志，不自锁死 |
| 登录状态下访问 `settings:get` | 允许；未登录时 `UNAUTHENTICATED` 并被推回登录页 |
| 应用启动时 `auth:get-state` 失败 | 显示现有「无法确认登录状态」+ 重试，不默认放行 |

---

## 8. 迁移、兼容、发布与回滚

1. **执行顺序**：迁移 13（建表）→ 迁移 14（重建 `auth_user` + 播种 `loginEnabled`），均在迁移器事务内；失败回滚并拒绝启动（沿用现有行为）。
2. **升级**：随新版本自动执行，无需用户操作；升级前按现有发布流程备份 `ims-local.db`。
3. **兼容**：
   - 业务表（货品/颜色/图片）不受影响。
   - 未识别的 `app_settings` 行会被读取逻辑忽略而非删除，降级再升级不会丢数据（但降级启动会被 schema 版本检查拦住，见下）。
   - 前端与主进程必须同版本发布：`shared/*` 契约变化是破坏性的（通道改名、`AuthSession` → `AuthState`）。
4. **回滚**：schema 变为 14，旧构建（内置最高 12）会拒绝启动；回滚 = 恢复升级前数据库备份或发布支持 v14 的修复构建。不得运行时删表或伪造 `schema_migrations`。
5. **发布说明必须写明**：① 默认免登录；② 已设置过密码的用户升级后仍需登录，可在「全局设置 → 账户与登录」关闭；③ 从未改过默认密码的旧安装，其默认密码作废。

---

## 9. 安全考量与威胁模型

- **保护边界不变**：登录保护的是应用界面与 IPC 边界，不是磁盘加密。能读 `userData` 的人仍可读 SQLite（只含 scrypt 哈希）与图片。
- **免登录模式即完全不设防**：此时 `settings:*`、`auth:set-credentials`、全部业务 IPC 对任何能操作该应用的人开放。这是需求本身的定义，不是缺陷；对共享电脑的建议是在设置中开启密码登录。由此带来的「他人可先设置自己的密码再开启登录」也被接受（本机单用户场景）。
- **凭据隔离**：哈希只在 `auth_user`，通用设置写接口无法触达；GET 投影只有三个非敏感字段；`credentialConfigured` 泄露「是否设置过密码」，可接受。
- **登录页的用户名预填**：`auth:get-state` 在开启登录时会返回已配置用户名，用于预填登录表单。这是本地单用户应用的常规做法（等同于系统登录界面显示上次用户名），但确实允许任何能打开应用的人看到用户名；密码仍是唯一凭据。`auth:get-state` 只返回 `loginEnabled`、`username`、`signedIn` 三个值，绝不返回哈希、版本或会话 ID。
- **密码生命周期**：明文只存在于渲染层表单 state 与一次 IPC 载荷中，提交后立即清空；不写入 localStorage、不 console 输出、不进入错误对象、不进入设置表。
- **时序**：登录失败统一走 scrypt（含 dummy 哈希）；用户名比较不短路到跳过哈希。
- **密码策略**：新凭据 8–128；不强制字符组合（与前置设计一致）；不提供找回，忘记密码且登录开启时的恢复手段是恢复数据库备份（文档化）。
- **无残留后门**：不得保留「跳过登录」的测试开关；测试通过真实 IPC 与隔离用户目录完成。
- **限流**：v1 不做登录限流（scrypt N=32768 已使暴力尝试代价较高）；若后续加入，必须只影响登录通道，不影响自动保存等业务路径。

---

## 10. 实施步骤与文件归属

### 10.1 文件归属与执行顺序

`src/shared/auth.ts` 的改造是破坏性的：`AuthSession` → `AuthState`、通道改名。任何一处改动都会让渲染层立刻无法通过 `typecheck`，因此**先把后端契约 + 渲染层认证门的最小适配放在同一个分支**，再让设置面板并行/接续开发。

| 阶段 | 任务 | 文件 |
|---|---|---|
| **0** | `t_509bab52`（本文档） | 新增 `docs/superpowers/specs/2026-11-02-global-settings-design.md` |
| **1（先）** | `t_ba4a2ca0` | **新增**：`src/shared/api.ts`、`src/shared/settings.ts`、`src/main/settings/registry.ts`、`src/main/settings/store.ts`、`src/main/settings/index.ts`、`src/main/migrations/013-create-app-settings.ts`、`src/main/migrations/014-auth-to-settings.ts`、`tests/settings.test.mjs`<br>**重写**：`src/shared/auth.ts`、`src/main/auth.ts`、`src/main/auth-guard.ts`<br>**修改**：`src/main/migrations/index.ts`、`src/main/index.ts`、`src/main/goods-images.ts`、`src/preload/index.ts`、`README.md`<br>**渲染层最小适配（仅为保持 typecheck / test:ui 绿）**：`AuthGate.tsx`（新 `AuthState` + `useAuthState()`）、`LoginPage.tsx`（预填用户名、新结果类型）、删除 `ChangePasswordPage.tsx`、`runtime.d.ts`（`settingsApi`）<br>**测试**：`tests/auth.test.mjs`、`tests/goods.test.mjs`、`tests/auth-ui.test.mjs`、`tests/catalog-ui.electron.cjs`（只改认证前置：去掉强制登录/改密，改为默认免登录 + 通过 `authApi` 造登录态） |
| **2（依赖 1）** | `t_ee38a5b0` | **新增**：`src/renderer/src/components/settings/registry.ts`、`SettingsProvider.tsx`、`SettingsDrawer.tsx`、`AccountLoginSection.tsx`、`ToggleSwitch.tsx`、`validate-credentials.ts`<br>**修改**：`App.tsx`（齿轮 + 抽屉挂载 + 退出按钮仅在 `loginEnabled` 时显示）、`Icon.tsx`（导出 `IconName` + 齿轮）、`styles.css`、`tests/catalog-ui.electron.cjs`（追加设置面板场景） |
| **3（依赖 1、2）** | `t_f752297c` | 登录引导端到端加固：首次开启、关闭即免登录、会话清理、边界场景、完整 UI 场景与发布说明校验 |
| **4** | QA `t_985cbb68` | 端到端场景与缺陷清单 |

**禁止跨阶段修改**：阶段 2 不得改 `src/shared/*`、`src/preload/*`、`src/main/*`、`AuthGate.tsx`、`LoginPage.tsx`；阶段 1 不得改 `App.tsx`、`components/settings/*`、`Icon.tsx`、`styles.css`（认证门适配只复用现有样式）。

**热点文件**（同一时间只允许一个 owner）：`src/shared/auth.ts`、`src/preload/index.ts`、`src/main/auth.ts`、`src/renderer/src/App.tsx`、`tests/catalog-ui.electron.cjs`。`tests/catalog-ui.electron.cjs` 由阶段 1、2、3 依次追加不同段落，合入前必须 rebase 到最新 `main`。

### 10.2 推荐实施顺序

1. **契约层**：落地 `shared/api.ts`、`shared/settings.ts`、重写 `shared/auth.ts`（含 `AuthState`、`SetCredentialsRequest`、新通道名）。
2. **存储层**：注册表 + store + 迁移 13/14 + `tests/settings.test.mjs`（默认值、合并、原子写、拒绝未知字段、v12 夹具升级）。
3. **认证层**：`auth.ts` 重写（策略守卫、凭据、会话、事件）+ `auth-guard.ts` + `goods-images.ts` + `preload`。
4. **渲染层最小适配**（同分支，保证绿）：`AuthGate` 两态 + `useAuthState()`、`LoginPage` 预填、删除 `ChangePasswordPage`、`runtime.d.ts`、`tests/auth-ui.test.mjs`。
5. **测试与文档（阶段 1 收尾）**：`tests/auth.test.mjs`、`tests/goods.test.mjs`、`tests/catalog-ui.electron.cjs` 认证前置、`README.md`；命令 `pnpm test && pnpm run typecheck && pnpm run test:ui` 全绿。
6. **设置面板（阶段 2）**：`SettingsProvider` + `SettingsDrawer` + 注册表 + 齿轮/抽屉挂载；再做账户区块（开关、内联表单、确认条、错误映射、可访问性）；最后补 UI 场景。
7. **登录流程加固（阶段 3）**：开启即保持登录、关闭即免登录、会话清理、边界场景与回归。
8. **QA（阶段 4）**：端到端验证与缺陷清单。

### 10.3 明确不改动的部分

- `package.json` / `pnpm-lock.yaml`：无新依赖。
- `electron.vite.config.ts` / `electron-builder.yml`：无新入口。
- 迁移 001–012：不得改写历史迁移。
- `src/main/database.ts`：继续只负责打开库与跑迁移。
- `src/main/password.ts`：哈希格式与参数不变（仅调用方改为设置面板路径）。

---

## 11. 测试计划与验收标准

### 11.1 后端（`tests/settings.test.mjs`、`tests/auth.test.mjs`、`tests/goods.test.mjs`）

迁移与默认值：

1. 全新库 `runMigrations(...) === 14`；`app_settings` 为空；`auth_user` 为 0 行；`settings:get` 返回 `{ loginEnabled: false, username: null, credentialConfigured: false }`。
2. v12 夹具（`must_change_password = 0`）升级后该行保留、`loginEnabled = true`、`username` 正确。
3. v12 夹具（`must_change_password = 1`）升级后该行删除、`loginEnabled = false`。
4. 重复执行 `runMigrations` 与重新打开数据库，设置与账号状态不变（幂等）。
5. 旧库业务数据（货品/颜色/图片记录）在升级后完整。

设置读写：

6. `settings:update` 未知节 / 未知字段 / 只读字段 / 类型错误分别返回对应 code 与 `path`，且库中无任何写入（含同 patch 中合法的字段）。
7. 空 patch 与等值 patch：返回成功、`updated_at` 不变、不推送事件。
8. 已开启时 `settings:get` 未认证返回 `UNAUTHENTICATED` 并推送 `auth:state-changed`；免登录时公开可读。
9. `GET` 序列化结果中不含 `scrypt$`、不含密码原文、不含 `password_version`。

凭据与登录：

10. 首次 `setCredentials`（免登录、无 `currentPassword`、`enableLogin: true`）：`loginEnabled = true`、`signedIn = true`、哈希写入、版本 +1。
11. `loginEnabled = true` 时缺 `currentPassword` → `INVALID_INPUT`；错误 → `INVALID_CREDENTIALS`（`path: currentPassword`）且会话不失效；正确 → 旧密码失效、当前会话保留、其他会话被撤销。
12. 密码边界：7 位、129 位拒绝；8 位、128 位接受；两次不一致 → `PASSWORD_MISMATCH`；提交的新密码与当前密码相同 → `PASSWORD_UNCHANGED`；只改用户名（不提交密码）成功。
13. 用户名边界：空、纯空白、65 字符、含 `\u0000` 拒绝；中文与空格（非首尾）接受；存储为 trim 后值。
14. `loginEnabled = false` 时 `auth:login` → `LOGIN_DISABLED`；密码错误统一 `INVALID_CREDENTIALS` 且两者耗时同量级（dummy 哈希生效）。
15. 关闭登录：所有会话清空、`auth:state-changed` 推送、后续业务通道免登录可用。
16. 开启登录后未登录调用任一 `goods:*` / `goods-transfer:*` 通道：拒绝、无副作用、推送最新 `AuthState`。
17. 图片协议：免登录可读；开启且无会话返回 401；登录后可读；退出后再次 401。
18. 并发：两个并发 `setCredentials` 不能由旧 `password_version` 覆盖新版本（后者得到 `UNAUTHENTICATED` 或串行成功，但版本单调递增）。
19. `exposed.keys()` 断言更新为 `['runtime','authApi','goodsApi','goodsTransferApi','settingsApi']`；`authApi` 方法名与 5.2 一致。

### 11.2 前端单元渲染（`tests/auth-ui.test.mjs`，Vite SSR）

1. 删除 `ChangePasswordPage` 的三条用例；`validate-credentials` 的等价用例迁到设置面板的纯函数校验测试（长度 8/128/129、确认不一致、留空表示不改密码）。
2. `AuthGate` 初次渲染仍是「正在确认登录状态」，且不渲染工作区（保留现有断言）。
3. `AuthState` 为 `{ loginEnabled: false }` 时直接渲染工作区；为 `{ loginEnabled: true, username: 'alan', signedIn: false }` 时渲染登录页且用户名已预填。
4. `App` 首屏仍不出现「货品目录 / 新增货品」（避免数据请求提前发生）。

### 11.3 真实 Electron 端到端（`tests/catalog-ui.electron.cjs`）

**阶段 1（认证前置改造）**

1. 全新隔离用户目录启动：无登录页、无 `auth:login` 调用，直接渲染工作区。
2. 通过渲染进程调用 `authApi.setCredentials({..., enableLogin: true })` 造出登录态，再新建一个 `BrowserWindow`（等价于「重启」）验证：显示登录页、用户名已预填、错误密码统一报错、正确密码进入工作区。
3. 关闭登录后：免登录进入，退出按钮消失。
4. 原有目录/导入导出/箱规用例在免登录默认态下继续通过；`failNextSession` 用例仍显示「无法确认登录状态」并可重试。

> 说明：主进程会话按 `webContents.id` 绑定，`reload()` 会保留同一 id；要模拟「重启后必须登录」，必须新建 `BrowserWindow`（或重建应用），不能只 reload。

**阶段 2/3（设置面板场景）**

5. 齿轮打开抽屉：`[role=dialog]` 可见、标题「全局设置」、区块「账户与登录」存在；Esc 关闭；关闭后焦点回到齿轮。
6. 开启登录（首次）：开关展开内联表单，短密码/不一致有字段错误；保存成功后开关为开、显示用户名、无整页跳转。
7. 已登录状态修改密码：旧密码错误有字段错误；成功后旧密码登录失败、新密码成功；只改用户名（密码留空）成功。
8. 关闭登录：确认条出现，确认后立即免登录、退出按钮消失。
9. 设置写入不泄露秘密：DOM 与 `console` 中不出现密码原文。
10. 800×500 视口下抽屉内容可滚动、不与顶栏重叠（覆盖既有视口回归场景）。

### 11.4 验证命令（真实输出为准）

```bash
pnpm test
pnpm run typecheck
pnpm run test:ui
pnpm run test:pdf
pnpm run build
```

### 11.5 验收标准（文档层面）

- [ ] 数据模型、存储位置、默认值合并规则、迁移 13/14 与升级矩阵明确，可直接编码。
- [ ] `settings:get`、`settings:update`、`auth:set-credentials`、`auth:login`、`auth:get-state`、`auth:logout` 的请求/响应/错误码/认证策略无歧义。
- [ ] 前端组件树、区块注册表 API、抽屉交互、账户区块状态矩阵与文案可直接实现。
- [ ] 「默认免登录 / 开启后强制鉴权 / 关闭后恢复免登录」与相对旧逻辑的 10 处变更点全部列出。
- [ ] 迁移、兼容、回滚、发布说明与测试计划可执行。

---

## 12. 风险与未决项

| 风险 | 影响 | 缓解 |
|---|---|---|
| `auth_user` 重建迁移写错会丢账号 | 已设置密码的用户无法登录 | 迁移单事务；用 v12 夹具覆盖两种 `must_change_password` 值；发布前备份数据库 |
| 并行工作树改同一热点文件 | 合并冲突、契约漂移 | 10.1 的归属表 + 契约先行；热点文件只有一个 owner |
| 现有 UI 测试大量依赖强制登录 | 测试重写工作量大 | 先在免登录默认态跑通旧用例，再补登录场景 |
| 已设置密码的用户升级后仍被要求登录 | 与「默认免登录」的直觉不符 | 发布说明写明；设置面板一键关闭 |
| 免登录模式被误认为「有安全保护」 | 用户误判 | README 与设置面板文案明确「当前无需登录」；威胁模型写进文档 |
| 忘记密码且登录开启 | 无法进入应用 | 文档给出恢复备份路径；关闭登录需要当前密码确认（D10） |

**未决项（已有默认结论，产品可推翻）**：

- O1：关闭登录用「就地确认条」而非二次弹窗 —— 默认按本文实现。
- O2：用户名允许中文与内部空格，禁止控制字符 —— 默认按 5.5 第 1 条。
- O3：顶栏保留「本地模式」徽标不变 —— 默认保留。

---

## 13. 备选方案与取舍（补充 D1–D14）

- **设置文件 vs SQLite**：文件方案在 Electron 里需要自己处理原子写、并发与损坏恢复；SQLite 已有 WAL 与事务，且账号状态本来就在库里，跨表一致性（开启登录 + 写凭据）只能靠同库事务保证。
- **每节一个 JSON Blob**：读写简单，但 `PATCH` 必须读改写整节，多窗口/多入口时容易丢字段；字段级行天然支持部分更新与「删行即默认」。
- **服务端下发 schema 驱动 UI**：可以让前端完全动态，但每个设置项仍需要专门控件与文案，收益低、契约面变大；改为「服务端只给值，前端注册区块」。
- **保留 `must_change_password` 兼容双流程**：会出现「开关关闭但仍要求改密」的组合，状态机与测试成本翻倍；直接退役更干净。
- **开启登录立即登出当前窗口**：实现最简单，但用户刚输入完密码就被踢到登录页，明显是缺陷；改为开启时建立会话。
- **在登录页也放齿轮**：等于给出免鉴权的设置入口，安全性直接归零；明确不提供。
- **`PUT /settings` 全量替换**：跨版本会清掉未知字段；只保留 `PATCH` 语义。

---

## 14. 附：一次典型交互的时序

```text
用户点击「密码登录」开关（未配置凭据）
  Renderer: AccountLoginSection 展开内联表单
  用户填写 alan / ******** / ********  →「保存并开启」
  Renderer → Main: auth:set-credentials { username, password, confirmPassword, enableLogin: true }
  Main:
    1. 校验字段（长度、确认一致）
    2. await hashPassword(password)                     // 事务外
    3. BEGIN IMMEDIATE
       UPSERT auth_user(id=1, username, hash, version+1)
       UPSERT app_settings('auth','loginEnabled','true')
       COMMIT
    4. 撤销其他窗口会话；为 sender 建立会话
    5. 推送 settings:changed(完整快照) → auth:state-changed({loginEnabled:true, username:'alan', signedIn:true})
  Main → Renderer: { ok:true, value:{ settings, auth } }
  Renderer: 开关保持开、表单收起、显示「当前账户：alan」
```
