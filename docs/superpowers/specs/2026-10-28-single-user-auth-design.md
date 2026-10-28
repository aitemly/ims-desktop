# IMS Local 本地单用户登录设计

日期：2026-10-28  
对应任务：`t_95dd7318`  
下游任务：后端 `t_198994a7`、前端 `t_4b173c6f`

## 1. 背景、目标与非目标

### 1.1 目标

为现有本地 Electron 应用增加唯一的 `admin` 账号。首次初始化密码为 `1234546`，首次成功登录后必须修改密码；修改完成前，主进程和渲染进程都不能进入或执行普通货品功能。方案应沿用现有 SQLite 迁移、窄范围 IPC、`contextBridge` 和 React 条件渲染，不引入新的服务或依赖。

### 1.2 非目标

- 不提供注册、忘记密码、自助重置、账号管理、多用户、角色或权限矩阵。
- 不提供“记住我”、持久会话、跨设备同步、远程登录或外部身份服务。
- 不引入 HTTP 服务、JWT、OAuth、React Router、Cookie 认证或第三方原生密码库。
- 不把应用登录等同于磁盘加密。拥有操作系统数据目录访问权的人仍可直接读取 SQLite 和图片；本功能保护的是应用界面及应用 IPC 边界。

## 2. 当前架构事实

以下结论来自当前工作树代码，而非假设：

- **技术栈与入口**：`package.json` 使用 Electron 44、React 19、TypeScript、electron-vite、Node.js 24；应用入口是 `out/main/index.js`。源码入口为 `src/main/index.ts`、`src/preload/index.ts`、`src/renderer/src/main.tsx`。
- **进程安全边界**：`src/main/index.ts:25-38` 创建窗口时启用 `contextIsolation` 和 `sandbox`，关闭 `nodeIntegration`。没有 Node 能力直接暴露给 React。
- **启动顺序**：`src/main/index.ts:53-62` 在 `app.whenReady()` 后初始化 SQLite，再注册图片协议和业务 IPC，最后创建窗口。数据库或迁移失败会阻止启动。
- **路由现状**：没有 React Router、URL 路由或 HTTP 路由。`src/renderer/src/App.tsx` 是单一货品工作区，通过 React state 控制表格/卡片、编辑、库存及导入导出弹窗。
- **数据加载**：`src/renderer/src/App.tsx:66-88` 在工作区挂载后立即调用 `window.goodsApi.listPage`。因此认证门必须位于该工作区的上层，不能在数据加载后再隐藏页面。
- **持久化**：`src/main/database.ts` 使用 Electron 内置 Node.js 的 `node:sqlite`，数据库为 `app.getPath('userData')/ims-local.db`，启用外键和 WAL。`src/main/migrations/index.ts` 当前最高版本为 11，每个迁移在 `BEGIN IMMEDIATE` 事务中执行并记录 `schema_migrations`。
- **现有 IPC**：`src/main/goods.ts` 注册 9 个 `goods:*` 通道；`src/main/goods-transfer.ts` 注册 5 个 `goods-transfer:*` 通道。`src/preload/index.ts` 通过 `contextBridge` 暴露 `goodsApi`、`goodsTransferApi` 和非敏感的 `runtime`。
- **其他资源边界**：`src/main/goods-images.ts` 的 `ims-image://local/<uuid>.<ext>` 可读取本地货品图片；导入导出预览令牌在主进程内存中按 `event.sender.id` 隔离，有效期 15 分钟。
- **前端组件与样式**：业务组件集中在 `src/renderer/src/components`，公共样式在 `src/renderer/src/styles.css`。现有 `Icon`、`button primary`、弹窗、错误 banner 和加载样式可复用。
- **错误惯例**：预期业务校验错误使用 `{ ok: false, message }` 或 `{ ok: false, error }` 风格的可判别结果；意外 IPC 错误通过 rejected Promise 传播。`goods-transfer.ts` 会捕获普通业务错误，因此认证守卫必须放在它的普通结果包装器之外。
- **测试设施**：`pnpm test` 执行 Node 内建测试运行器 `node --test tests/*.test.mjs`；测试通过 Vite `ssrLoadModule` 加载 TypeScript，并模拟 Electron、`node:sqlite` 临时数据库和 React SSR。`test:ui` 使用真实 Electron、构建后的 preload/IPC 和隔离用户目录；另有 `test:pdf`。
- **既有认证**：源码中没有登录、密码哈希、认证会话或 Cookie 实现。`sessionData` 仅用于 Electron 数据目录兼容，不是应用会话。
- **配置**：`electron.vite.config.ts` 仅配置三个进程的构建；认证不需要新增环境变量。数据库目录兼容逻辑必须保持不变。

## 3. 总体设计与组件边界

采用“**SQLite 持久化账号状态 + 主进程内存会话 + preload 窄接口 + React 顶层认证门**”。

```text
React AuthGate
  ├─ unauthenticated          → LoginPage
  ├─ password-change-required → ForceChangePasswordPage
  └─ authenticated            → 现有 Catalog/GoodsWorkspace
              │
              ▼
       window.authApi（contextBridge）
              │ ipcRenderer.invoke / on
              ▼
Electron 主进程 auth.ts
  ├─ SQLite auth_user：哈希、强制改密标记、password_version
  ├─ Map<webContentsId, Session>：仅内存，不落盘
  └─ withAuthGuard：保护 goods / goods-transfer / 图片资源
```

职责划分：

- `src/main/password.ts`：纯密码哈希和校验，不依赖 Electron 或数据库，避免迁移循环依赖。
- `src/main/auth.ts`：账号读取、登录、改密、会话生命周期、认证 IPC 和会话事件。
- `src/main/auth-guard.ts`：普通业务 IPC 的统一守卫包装器；如果为减少文件数量，也可并入 `auth.ts` 后从这里导出，但业务模块不得各自解释密码或会话。
- `src/shared/auth.ts`：前后端共享的通道名、请求、响应和错误联合类型；不得包含初始密码、哈希或会话令牌。
- `src/preload/index.ts`：只暴露 `authApi`，不暴露通用 IPC、数据库、哈希或 session ID。
- 渲染进程只保存 `AuthSession` 展示状态，不保存密码哈希、session ID 或持久化令牌。

## 4. 数据模型与幂等初始化

### 4.1 新增迁移 12

新增 `src/main/migrations/012-create-auth-user.ts` 并在 `src/main/migrations/index.ts` 末尾注册版本 12，名称 `create-auth-user`。

```sql
CREATE TABLE IF NOT EXISTS auth_user (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL UNIQUE CHECK (username = 'admin'),
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1
    CHECK (must_change_password IN (0, 1)),
  password_version INTEGER NOT NULL DEFAULT 1
    CHECK (password_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

表名使用单数 `auth_user`，数据库约束和代码都固定单行 `id = 1`，避免把本次需求实现成通用用户系统。

迁移在同一事务中执行：

```sql
INSERT INTO auth_user (
  id, username, password_hash, must_change_password,
  password_version, created_at, updated_at
) VALUES (1, 'admin', ?, 1, 1, ?, ?)
ON CONFLICT(id) DO NOTHING;
```

规则：

1. 只有迁移 12 负责创建默认账号，启动时不再执行“每次发现 admin 就重置密码”的初始化。
2. 哈希每次由随机盐生成；`ON CONFLICT(id) DO NOTHING` 保证重复执行 `up`、重复运行迁移或重复启动均不覆盖已有哈希、改密标记、版本和时间。
3. 不用“密码是否仍等于 1234546”推导首次状态，唯一依据是持久化的 `must_change_password`。
4. 首次改密成功前退出应用，标记仍为 1，下次启动仍走强制改密；成功后重启不得恢复默认密码或标记。
5. 现有 v1–v11 数据库只增加认证表，货品、颜色、图片及 `appData/IMS Local` 路径不变。
6. 迁移失败沿用现有行为：回滚并拒绝启动，不能打开一个绕过登录的空壳窗口。

### 4.2 密码哈希

使用 Node.js 24 自带的 `node:crypto.scrypt` / 迁移中的一次性 `scryptSync`，不增加依赖。

固定首版参数：

- `N = 32768`
- `r = 8`
- `p = 1`
- derived key 64 字节
- 随机盐 16 字节，来自 `randomBytes`
- `maxmem = 64 MiB`

存储为带版本和参数的单字段格式：

```text
scrypt$v=1$N=32768$r=8$p=1$<base64url-salt>$<base64url-derived-key>
```

实现要求：

- 迁移执行器是同步的，首次创建哈希可使用一次 `scryptSync`；登录和改密使用异步 `scrypt`，避免每次操作阻塞主进程。
- 校验解析算法版本和参数，限制参数范围；派生后使用 `timingSafeEqual`，先处理长度不一致，避免异常或长度时序差异。
- 账号不存在时也对一个固定的无效/虚拟哈希执行同类派生校验，最终统一返回无效凭据，避免明显的用户枚举时序差异。
- 哈希包含随机盐，两个新数据库中的默认密码哈希应不同。
- 明文密码不得写入数据库、日志、错误对象、会话、持久化前端状态或分析事件。源码中的默认密码常量仅用于首次迁移和明确的测试夹具。

## 5. 会话机制与强制改密状态

### 5.1 主进程内存会话

不使用 Cookie 或 renderer token。登录成功后，主进程生成随机 session ID，并保存：

```ts
interface SessionRecord {
  id: string                 // randomUUID/randomBytes，仅主进程可见
  webContentsId: number      // Map key，绑定 event.sender.id
  passwordVersion: number
  createdAt: number
}
```

会话保存在 `Map<number, SessionRecord>`，通过 Electron 不可由页面伪造的 `event.sender.id` 找到。`authApi` 不让 renderer 提交或读取 session ID。

会话失效条件：

- 应用主进程退出；
- 对应 `webContents` 销毁；
- 当前窗口主动退出登录；
- 另一会话改密使 `password_version` 增加；
- 会话记录缺失或其 `passwordVersion` 与数据库当前版本不一致。

首版不增加定时/空闲过期，避免额外的计时器和本地 UX 复杂度；接口仍统一处理所有“会话已失效”情况。应用重启必定要求重新登录。窗口内普通 renderer reload 可沿用同一主进程会话，但 `must_change_password = 1` 时仍只能改密。

### 5.2 三种认证状态

共享类型使用判别联合，禁止出现“未登录但 username 为 admin”之类的组合：

```ts
export type AuthSession =
  | { status: 'unauthenticated' }
  | { status: 'password-change-required'; username: 'admin' }
  | { status: 'authenticated'; username: 'admin' }
```

状态规则：

- 无有效内存会话：`unauthenticated`。
- 有有效会话且数据库 `must_change_password = 1`：`password-change-required`。
- 有有效会话且标记为 0：`authenticated`。

强制改密不是仅由前端隐藏按钮实现：

- `password-change-required` 可以调用 `auth:change-password`、`auth:get-session`、`auth:logout`。
- 它不能调用任何 `goods:*`、`goods-transfer:*`，也不能读取 `ims-image://`。
- 只有 `authenticated` 才通过普通业务守卫。

### 5.3 改密后的会话处理

改密流程：

1. 要求当前 `event.sender` 已有有效会话，两种已登录状态均可。
2. 读取当前账号，验证 `currentPassword`；校验新密码和确认密码。
3. 生成全新的随机盐和 scrypt 哈希。
4. 在 `BEGIN IMMEDIATE` 事务中重读账号，并以改密前的 `password_version` 做乐观并发校验；更新哈希、`must_change_password = 0`、`password_version = old + 1`、`updated_at`。
5. 数据库提交失败时，不改动任何会话。
6. 提交成功后，删除并通知所有其他 session；当前 session 更新为新的 `passwordVersion`，同时轮换其私有 session ID 但保持当前 `webContents` 登录。
7. 返回 `authenticated`，当前窗口直接进入工作区；旧密码和其他旧会话均失效。

异步 scrypt 会 yield。实现应串行化认证写操作，或在提交前用上述版本校验拒绝交错改密，不能用过期快照覆盖更新。

## 6. IPC 接口契约（前后端共同冻结）

### 6.1 共享类型与通道

`src/shared/auth.ts`：

```ts
export const AUTH_CHANNELS = {
  getSession: 'auth:get-session',
  login: 'auth:login',
  changePassword: 'auth:change-password',
  logout: 'auth:logout',
  sessionChanged: 'auth:session-changed'
} as const

export interface LoginRequest {
  username: string
  password: string
}

export interface ChangePasswordRequest {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'INVALID_INPUT'
  | 'PASSWORD_MISMATCH'
  | 'PASSWORD_UNCHANGED'
  | 'UNAUTHENTICATED'

export type AuthFailure = {
  ok: false
  error: {
    code: AuthErrorCode
    message: string
    field?: 'username' | 'currentPassword' | 'newPassword' | 'confirmPassword'
  }
}

export type AuthResult<T> = { ok: true; value: T } | AuthFailure
export type AuthenticatedSession = Extract<AuthSession, { status: 'authenticated' }>
export type LoginSession = Exclude<AuthSession, { status: 'unauthenticated' }>

export interface AuthBridge {
  getSession(): Promise<AuthSession>
  login(input: LoginRequest): Promise<AuthResult<LoginSession>>
  changePassword(input: ChangePasswordRequest): Promise<AuthResult<AuthenticatedSession>>
  logout(): Promise<{ status: 'unauthenticated' }>
  onSessionChanged(listener: (session: AuthSession) => void): () => void
}
```

`onSessionChanged` 在 preload 中包装 `ipcRenderer.on`，返回移除同一 listener 的清理函数；不向页面暴露原始 `IpcRendererEvent`。

### 6.2 `auth:get-session`

请求：无参数。主进程根据 `event.sender.id` 检查会话，并返回三种 `AuthSession` 之一。

示例：

```json
{ "status": "unauthenticated" }
```

```json
{ "status": "password-change-required", "username": "admin" }
```

```json
{ "status": "authenticated", "username": "admin" }
```

该接口不返回哈希、密码、数据库 ID、session ID 或其他账号元数据。

### 6.3 `auth:login`

请求：

```json
{ "username": "admin", "password": "1234546" }
```

首次成功响应：

```json
{
  "ok": true,
  "value": { "status": "password-change-required", "username": "admin" }
}
```

完成过改密后的成功响应：

```json
{
  "ok": true,
  "value": { "status": "authenticated", "username": "admin" }
}
```

错误用户名或错误密码必须得到相同响应：

```json
{
  "ok": false,
  "error": { "code": "INVALID_CREDENTIALS", "message": "用户名或密码错误" }
}
```

规则：

- 用户名 trim 后必须精确等于 `admin`；密码不 trim、不改大小写。
- 登录密码允许 1–128 个字符，因此初始 7 位密码可以登录；空值和错误类型为 `INVALID_INPUT`。
- 登录成功创建/轮换当前 `webContents` 的 session；失败不能泄露账号存在性、哈希信息或具体校验环节。

### 6.4 `auth:change-password`

请求：

```json
{
  "currentPassword": "1234546",
  "newPassword": "new-password-2026",
  "confirmPassword": "new-password-2026"
}
```

成功响应：

```json
{
  "ok": true,
  "value": { "status": "authenticated", "username": "admin" }
}
```

密码规则由主进程权威执行，前端只做相同提示：

- 三个字段都必须是字符串；当前密码不 trim。
- 新密码为 8–128 个字符；允许空格和 Unicode，不做无意义的trim，也不强制组合规则。
- `newPassword === confirmPassword`，否则 `PASSWORD_MISMATCH`，field 为 `confirmPassword`。
- `newPassword !== currentPassword`，否则 `PASSWORD_UNCHANGED`，field 为 `newPassword`。
- 当前密码错误返回 `INVALID_CREDENTIALS`、message `当前密码错误`、field `currentPassword`，不注销当前会话，允许重试。
- 无有效会话返回 `UNAUTHENTICATED`、message `登录状态已失效，请重新登录`。
- 格式错误返回 `INVALID_INPUT`，message 明确指出 8–128 位或必填要求。

### 6.5 `auth:logout`

无参数，删除当前 `webContents` 的 session，清理其 session 生命周期 listener，并始终返回：

```json
{ "status": "unauthenticated" }
```

重复退出保持幂等。退出后所有普通业务 IPC 均被拒绝，React 工作区卸载。

### 6.6 `auth:session-changed` 推送

负载为完整 `AuthSession`，不是增量 patch。以下来源都发送最新状态：

- 登录、退出、改密成功；
- 改密撤销其他会话；
- 普通业务守卫发现未登录、版本失效或仍需改密；
- `webContents` 销毁前无需向已销毁目标发送。

renderer 以最后一次完整状态为准，不自行猜测服务器状态。

## 7. 普通资源保护与错误传播

### 7.1 统一 IPC 守卫

新增类似以下职责的 `withAuthGuard`（名字可调整，语义不变）：

```ts
protectedHandle(channel, (event, ...args) => {
  requireAuthenticatedSession(event) // 只允许 status = authenticated
  return originalHandler(event, ...args)
})
```

将 `src/main/goods.ts` 的 9 个通道和 `src/main/goods-transfer.ts` 的 5 个通道全部改为受保护注册。守卫必须位于 `toMutationResult` / 导入导出 `result` 的普通错误包装之外。

守卫失败时：

1. 先向该 `event.sender` 推送最新 `AuthSession`；
2. 再抛出 `UNAUTHENTICATED` 或 `PASSWORD_CHANGE_REQUIRED` 对应的访问错误；
3. 不执行数据库读写、文件对话框、导入导出、删除或撤销等副作用。

这样现有业务 API 不必增加会破坏所有组件的包装字段，renderer 也能通过统一 session 事件立即切换认证页。组件原有的普通错误处理继续负责非认证错误。

### 7.2 图片协议与其他入口

- `src/main/goods-images.ts` 在解析和读取文件之前检查当前应用是否有完整 `authenticated` 会话；无会话或强制改密时返回 `Response(null, { status: 401 })`。当前只有一个可见业务窗口，隐藏解码/打印窗口不持有登录会话。
- **已知折中（图片协议不按请求窗口绑定）**：该检查是应用级的，即“当前是否存在任意一个完全认证的会话”，而不是按发起请求的 `webContents` 逐个校验。原因是 `protocol.handle` 的回调拿不到请求方 `webContents`，按窗口绑定需要改用带令牌的 URL 或会话级协议注册，工程代价大于收益。因此若同时存在“已完全认证的窗口 A”和“未登录或仍需改密的窗口 B”，B 理论上可直接请求 `ims-image://local/<uuid>.<ext>`。实际可利用性很低：图片文件名是不可猜测的 UUID，且登录/改密页面不接触货品数据、拿不到文件名。该折中属于设计层面接受的残余风险，不是待修复缺陷。
- 图片路径 UUID 校验和路径穿越防护继续保留，认证不能替代原校验。
- `runtime` 仅返回版本号，可保持公开；所有货品业务通道与图片必须受保护。
- `auth:login`、`auth:get-session` 公开；`auth:logout` 幂等公开；`auth:change-password` 必须验证 session 和当前密码。
- 导入导出的临时 token 继续按 `event.sender.id` 校验且所有使用入口先过认证守卫。退出后可额外清理该 sender 的预览快照，但不是用 token 代替认证。

## 8. 前端认证门与跳转行为

### 8.1 不引入路由库

将现有 `App.tsx` 的货品工作区保留为独立组件（可命名 `GoodsWorkspace`），新增顶层 `AuthGate`。逻辑路由由状态条件渲染完成：

| 当前状态 | 唯一可见页面 | 禁止行为 |
|---|---|---|
| 初始化中 | 全页加载状态 | 不挂载工作区、不请求货品 |
| `unauthenticated` | 登录页 | 不挂载工作区 |
| `password-change-required` | 强制改密页 | 不挂载工作区，不能取消进入业务 |
| `authenticated` | 现有货品工作区 | 正常功能 |

`AuthGate` 挂载时先订阅 `onSessionChanged`，再调用 `getSession`，并处理卸载清理和晚到响应。收到新事件直接替换完整状态。状态从 authenticated 变为其他值时，工作区及其编辑、搜索、toast、撤销等敏感 UI state 通过卸载自然清除。

### 8.2 具体行为

- **首次启动**：显示登录页，账号可预填 `admin`，密码为空；不要在密码框自动填入默认密码。
- **登录失败**：保留用户名，清空密码，显示统一错误；提交期间禁用按钮并显示加载状态。
- **首次成功登录**：响应当即切换强制改密页，不先闪现工作区。
- **强制改密**：表单包含当前密码、新密码、确认密码；没有“跳过”或关闭到工作区的入口。可提供“退出登录”返回登录页。
- **改密成功**：响应为 authenticated，直接挂载工作区并让它执行现有首次 `listPage`；无需再次登录。
- **主动退出**：topbar 增加“退出登录”，调用 `authApi.logout` 后显示登录页。
- **会话失效**：任何受保护调用触发守卫后，session 事件将页面切回登录页；若数据库仍要求改密，则切到改密页。
- **启动查询失败**：显示全页“无法确认登录状态”及重试按钮，不默认放行工作区。
- **浏览器前进/后退**：没有 URL 路由，不作为绕过认证的手段；不能仅通过修改 React state 或 hash 获得主进程数据。

### 8.3 组件与可访问性

新增 `LoginPage.tsx`、`ChangePasswordPage.tsx`、`AuthGate.tsx`（也可放入 `components/auth/`）。复用现有视觉变量、`Icon`、按钮、spinner 和错误样式，在 `styles.css` 增加认证页布局和响应式规则。

- 使用真正的 `<form>` 和 submit，支持 Enter。
- 用户名 `autoComplete="username"`；当前密码 `autoComplete="current-password"`；新密码及确认 `autoComplete="new-password"`。
- 错误使用 `role="alert"`，加载使用 `role="status"`，输入有明确 label。
- 前端校验只改善体验，不能替代主进程校验；不能在 `console.log` 输出请求或密码。

## 9. 错误处理策略

| 场景 | 主进程契约 | 前端行为 |
|---|---|---|
| 登录用户名/密码错误 | `INVALID_CREDENTIALS`，统一文案 | 登录页内联提示，可重试 |
| 改密当前密码错误 | `INVALID_CREDENTIALS` + field | 聚焦当前密码，不注销 |
| 新密码格式错误 | `INVALID_INPUT` + field | 字段附近提示 |
| 两次新密码不同 | `PASSWORD_MISMATCH` | 确认密码字段提示 |
| 新旧密码相同 | `PASSWORD_UNCHANGED` | 新密码字段提示 |
| 改密时无会话 | `UNAUTHENTICATED` | 立即回登录页 |
| 普通 IPC 无会话 | 推送 unauthenticated 后 reject | AuthGate 回登录页，不执行重试放大 |
| 普通 IPC 仍需改密 | 推送 password-change-required 后 reject | AuthGate 回改密页 |
| 数据库、哈希、未知 IPC 故障 | rejected Promise；主进程记录不含秘密的诊断 | 通用“操作失败，请重试”，不暴露内部堆栈 |
| 迁移失败 | 回滚并终止启动 | 沿用现有启动失败行为 |

任何失败日志都不得包含 `LoginRequest`、`ChangePasswordRequest`、密码、完整哈希、session ID 或预览中的敏感数据。预期失败不得修改密码、强制改密标记、版本和业务数据。

## 10. 文件修改清单与并行归属

### 10.1 后端任务 `t_198994a7` 负责

新增：

- `src/shared/auth.ts`：第 6 节冻结契约；前端按此文件并行开发。
- `src/main/password.ts`：scrypt 格式、哈希和校验。
- `src/main/auth.ts`：session、认证服务、认证 IPC、状态推送。
- `src/main/auth-guard.ts`：普通 IPC 守卫；若并入 `auth.ts`，无需重复文件。
- `src/main/migrations/012-create-auth-user.ts`：表和默认 admin。
- `tests/auth.test.mjs`：独立临时数据库与 fake webContents 测试。

修改：

- `src/main/migrations/index.ts`：注册 12。
- `src/main/index.ts`：数据库迁移后注册认证处理器，再注册业务处理器和创建窗口。
- `src/main/goods.ts`：9 个业务通道统一受保护。
- `src/main/goods-transfer.ts`：5 个业务通道统一受保护；保持普通结果语义。
- `src/main/goods-images.ts`：图片读取前认证检查。
- `src/preload/index.ts`：实现 `authApi` 及事件退订，供前端直接使用。
- `tests/goods.test.mjs`：最新版本断言改为 12；为 fake sender 建立合法会话；更新 handler/exposed key 断言及图片协议前置条件。
- `README.md`：默认账号、首次改密、进程内会话、认证表和迁移 12 的行为。

后端拥有 `src/shared/auth.ts` 和 `src/preload/index.ts`，前端不要并行改这两个热点文件；前端只消费契约。

### 10.2 前端任务 `t_4b173c6f` 负责

新增：

- `src/renderer/src/components/AuthGate.tsx`
- `src/renderer/src/components/LoginPage.tsx`
- `src/renderer/src/components/ChangePasswordPage.tsx`

上述组件也可统一放入 `components/auth/`，不影响契约。

修改：

- `src/renderer/src/App.tsx`：顶层认证门与现有工作区分离，登录后才挂载业务；topbar 增加退出。
- `src/renderer/src/runtime.d.ts`：声明 `Window.authApi: AuthBridge`。
- `src/renderer/src/styles.css`：登录、强制改密、错误和响应式样式。
- `tests/catalog-ui.electron.cjs`：增加真实登录/改密/退出路径，并为直接 handler 调用的测试种子使用已认证 fake sender。

前端可先按 `AuthBridge` 做契约 mock，不得在最终版本保留跳过认证的 mock 或后门。

### 10.3 不需要修改

- `package.json`、`pnpm-lock.yaml`：使用 Node 内置 crypto，无新依赖或脚本。
- `electron.vite.config.ts`、`electron-builder.yml`：无新进程入口或外部资源。
- 现有货品数据库迁移 1–11：不得改写历史迁移。
- `src/main/database.ts`：继续由统一迁移器建表，不增加第二套启动初始化。

## 11. 测试计划

### 11.1 后端单元/集成测试

**迁移与初始化**

1. v11 数据库升级后为 v12，原货品/颜色数据完整，恰有一个 `admin`，`must_change_password = 1`、`password_version = 1`。
2. 默认密码能校验，错误密码不能；`password_hash` 不等于也不包含明文，格式和参数正确。
3. 两个新数据库的默认哈希盐不同。
4. 保存哈希、版本和时间后重复 `up`、`runMigrations` 和数据库重新初始化，值完全不变。
5. 完成改密后再次执行迁移/重启，不清除新哈希、不回置强制改密标记。
6. 现有所有 `runMigrations(...)=11` 断言更新为 12。

**认证与会话**

1. 初始 `getSession` 为 unauthenticated，所有普通 IPC 在无会话时拒绝且无副作用。
2. 错误用户名和错误密码返回相同 code/message；畸形输入为 INVALID_INPUT。
3. 默认登录进入 password-change-required；此状态调用每个 goods/transfer 通道均被阻止。
4. 无会话改密、当前密码错误、新密码过短/过长、确认不一致、新旧相同均失败且数据库不变。
5. 成功改密清除标记、增加版本、旧密码失效、新密码可登录；当前会话继续可用。
6. 两个 fake `webContents.id` 同时登录时，一个改密会撤销另一个并推送 unauthenticated，当前会话不被误删。
7. logout 幂等；销毁 sender 清理 session；应用/模块新会话容器不恢复旧登录。
8. 图片协议在未登录和强制改密时返回 401，完整认证后按原规则读取，退出后再次拒绝。
9. 认证错误位于导入导出普通 `TransferResult` 包装之外，不能被吞成普通校验失败。
10. 异步交错改密不能由旧 `password_version` 覆盖新版本。

**桥接**

- `authApi` 的每个方法与冻结通道一致；事件 listener 能退订；`Window` 不暴露 session ID。
- 更新 `tests/goods.test.mjs` 中原先以 `null` event 直接调用 handler 的测试，改用带 `sender.id/send` 的测试事件并完成合法认证，不能在生产守卫中增加 test bypass。

### 11.2 真实 Electron UI 测试

在 `tests/catalog-ui.electron.cjs` 开头验证：

1. 首屏是登录页，尚无 `goods:list-page` 请求，也无货品 DOM。
2. 错误密码显示通用错误；默认账号密码成功后只出现强制改密页。
3. 强制改密页不能通过按钮进入工作区，直接业务 IPC 仍被主进程拒绝。
4. 确认密码不一致、短密码有可见错误。
5. 成功改密后直接进入现有目录；退出后回登录页；用旧密码登录失败，用新密码登录后直接进入目录。
6. 会话失效事件能从工作区切回对应认证页。
7. 既有目录用例在一个已完成首次改密的隔离会话中运行，继续覆盖真实 preload/IPC。

### 11.3 最终验证命令

```bash
pnpm test
pnpm run typecheck
pnpm run test:ui
pnpm run test:pdf
pnpm run build
```

只有真实输出通过才能声称完成；不得仅凭静态检查声称 UI 或数据库行为已验证。

## 12. 迁移、兼容、发布与回滚

1. 后端先落地共享契约、迁移、认证与守卫；前端同时依据同一契约完成页面和 AuthGate。
2. 集成时不得放宽守卫来迁就旧 UI 测试；应修正测试的认证前置条件。
3. 发布新版本时自动执行加法式迁移 12，无需用户手工配置；升级前按现有发布流程备份 `ims-local.db`。
4. 已改密用户升级后续小版本不受影响；会话不落盘，每次应用重启重新登录是预期行为。
5. v12 只是新增认证表，业务表不变。但当前应用已有“旧代码遇到更高 schema 版本拒绝启动”的保护，因此**迁移后直接回滚到 v11 旧构建会拒绝启动**，不能声称无缝降级。
6. 需要回滚时，停止应用并恢复升级前数据库备份，或发布一个明确支持 v12 的修复构建；不要在运行时自动删除 `auth_user` 或伪造 `schema_migrations`。恢复备份后会丢失备份后的业务变更，应在发布说明中明确。

## 13. 方案取舍

- **主进程 sender 会话 vs Cookie/JWT**：选择前者。现有应用没有 HTTP，Cookie/JWT 会增加密钥、存储、过期和刷新问题；sender 绑定还能避免把 bearer token 暴露给 renderer。
- **内存会话 vs SQLite 会话**：选择内存。重启重新登录符合本地单用户场景，也避免持久 token 被盗用后绕过密码。
- **scrypt vs bcrypt/Argon2**：选择 scrypt。Node 24 原生支持，无需 electron-builder 处理原生模块重建；参数和盐随哈希自描述。
- **迁移内一次性初始化 vs 每次启动 ensure**：选择迁移内 `ON CONFLICT DO NOTHING`。它与 schema 版本处于同一事务，重启自然不会执行；每次启动 ensure 更容易误写重置逻辑。
- **React 条件认证门 vs React Router**：选择条件门。当前没有 URL 路由，增加路由库不会提升主进程安全，反而扩大改动。
- **统一守卫 vs 各 handler 自行检查**：选择统一包装，降低漏保护某个导入导出或删除通道的风险。
- **图片协议一并保护 vs 只保护 IPC**：选择一并保护。图片是业务数据的一部分；但它不是磁盘加密，仍遵循第 1 节威胁边界。

## 14. 验收标准

- [ ] 新库和已有 v11 库均幂等创建唯一 admin，默认密码仅首次可用，重启/迁移不重置已改密码。
- [ ] 数据库只保存带随机盐的 scrypt 哈希；日志和 IPC 不泄露密码、哈希或 session ID。
- [ ] 默认登录后持久状态为强制改密，主进程拒绝全部普通业务 IPC 和图片访问，前端无法跳过。
- [ ] 改密验证当前密码、长度、确认一致性及新旧差异；成功后清除标记并保留当前会话、撤销其他会话。
- [ ] 登录、改密、会话查询、退出及状态推送严格符合第 6 节契约。
- [ ] 未登录、强制改密、已认证三种页面跳转正确，认证前不挂载货品工作区或发出货品请求。
- [ ] 所有 goods、goods-transfer 和 ims-image 入口均有主进程保护；预期错误与未知错误策略符合第 9 节。
- [ ] 不引入注册、多用户、外部服务、HTTP、JWT、React Router 或新运行时依赖。
- [ ] 后端认证测试、现有测试、真实 Electron UI 测试、PDF 回归、类型检查和构建均以真实输出通过。
