# 单用户登录功能集成验收报告

- 验收任务：`t_b0e51975`
- 验收基线：`ims/auth-integration` @ `98efced`（含设计 `648cec9`、后端 `5cf30df`、前端 `b349989`、QA `c995d7d`、安全审查报告 `1bc9cc6`、箱规浮层修复 `cea353a`/`98efced`）
- 验收环境：macOS 26.6.2，Node 24.19.0（fnm），pnpm 12.14.0，Electron 44.9.0
- 验收日期：2026-10-28
- 结论：**可发布（approve）**。无阻断项；仅 2 项非阻断建议（S1、S2）延续自安全审查报告，1 项已知折中（M1）已在设计文档 7.2 节显式记录。

## 1. 集成范围核对

本任务不实现新功能，只做集成与验收。验收开始时发现两个上游产出未落在集成分支上，已在验收过程中补齐：

| 产出 | 提交 | 集成状态 |
| --- | --- | --- |
| 设计文档 | `648cec9` | 已含（经 `2dfe7a4` 合并） |
| 后端认证 | `5cf30df` | 已含 |
| 前端登录/强制改密 UI | `b349989` | 已含 |
| QA 认证测试（93/93） | `c995d7d` | 已含（`2dfe7a4` 的第一父提交） |
| 安全审查报告 | `1bc9cc6` | 已含 |
| 箱规浮层修复（D1） | `cea353a` + 合并 `98efced` | 已含 |

### 1.1 D1 缺陷的回收处理（重要）

`cea353a`（箱规建议浮层在 800×500 视口与输入框重叠）最初**不在** `ims/auth-integration` 的可达对象中：`wt/t_63eef341` 工作树已被移除，其分支引用随之删除，提交对象在 gc 后不可达。直接从本仓库无法 `git cat-file` 到该提交。

回收方式：在 kanban 工作区仓库 `/Users/alan/.hermes/kanban/boards/ims-desktop/workspaces/t_63eef341` 中找到了完整提交 `cea353a`（内容为 `CartonSizeInput.tsx` 将 `resize` 监听从 `positionMenu` 改为 `closeMenu`，以及 Electron 焦点测试补充 `window.webContents.focus()`），经 `git fetch` 拉回主仓库并合入集成分支。

修复后 `pnpm run test:ui` 的箱规断言（`bounds.top >= bounds.inputBottom + 4 || bounds.bottom <= bounds.inputTop - 4`）通过，验证该缺陷确已闭合。

## 2. 完整验证结果（逐条实跑）

所有命令均在 `ims/auth-integration` 内容的工作树中执行，输出为真实运行结果。

| 命令 | 结果 | 证据摘要 |
| --- | --- | --- |
| `pnpm test` | **通过 93/93** | `ℹ tests 93 / ℹ pass 93 / ℹ fail 0`，耗时 3532ms |
| `pnpm run typecheck` | **通过** | `tsc --noEmit` 退出码 0，无输出 |
| `pnpm run test:ui` | **通过 49/49** | 真实 Electron 全量 UI 场景通过，含全部 6 个认证场景 |
| `pnpm run test:pdf` | **通过 5/5** | mixed-images 6 cards / goods-packaging 1 / images-only 4 / text-only 12 / custom-no-watermark 24 |
| `pnpm run build` | **通过** | main / preload / renderer 三个进程生产构建完成 |

### 2.1 真实 Electron 认证场景（`pnpm run test:ui` 内实跑通过）

- `session query failure stays locked and offers a working retry` — 启动查询失败保持锁定且可重试
- `initial screen requires login without mounting or requesting the catalog` — 首屏为登录页，未挂载工作区、未请求货品
- `login disables duplicate submits and reports transport failures without exposing details` — 登录禁用重复提交、传输失败不泄露细节
- `invalid credentials stay on login and the first valid login forces password change` — 错误凭据停留在登录页，首次成功登录强制改密
- `password change validates input and enters the workspace only after success` — 改密校验通过后才进入工作区
- `logout, old-password rejection, new-password login and session invalidation follow auth state` — 退出、旧密码拒绝、新密码登录、会话失效

其中日志可见服务端强制改密的真实拒绝：`Error occurred in handler for 'goods:list': Error: PASSWORD_CHANGE_REQUIRED: 请先修改初始密码`（由 `src/main/auth.ts:179` `requireAuthenticated` 抛出）。

### 2.2 Node 认证测试（`tests/auth.test.mjs`，14 个）

覆盖：迁移 12 幂等与不重置密码、随机盐独立、畸形哈希不通过认证、登录统一失败与首次强制改密、校验失败不改库、改密保留当前会话并撤销其他会话且重初始化后仍生效、退出幂等与图片需完整认证、交错改密不覆盖新版本、守卫在业务副作用前拒绝、密码长度边界 8/128、连续轮换使全部旧密码与旧会话失效、纯空白用户名不认证、源码不记录密码/session/初始密码、preload 暴露冻结桥且可退订。

`tests/auth-ui.test.mjs`（6 个）覆盖渲染层：登录页预填 `admin` 但不暴露初始密码、改密确认与长度校验、强制改密页无绕过入口、AuthGate 在会话未知前不挂载受保护工作区、应用入口以认证门包裹工作区。

## 3. 实现与设计文档一致性核对

对照 `docs/superpowers/specs/2026-10-28-single-user-auth-design.md` 逐条核对。

### 3.1 字段契约（第 6 节）✅ 一致

`src/shared/auth.ts` 与设计 6.1 节冻结的契约逐字段一致：5 个通道名（`auth:get-session` / `auth:login` / `auth:change-password` / `auth:logout` / `auth:session-changed`）、`LoginRequest` / `ChangePasswordRequest` 字段名、5 个 `AuthErrorCode`、`AuthFailure`（含可选 `field`）、`AuthResult<T>`、`AuthSession` 三态判别联合、`AuthBridge` 五个方法。`src/preload/index.ts` 暴露的 `authApi` 与 `AuthBridge` 一一对应，`onSessionChanged` 返回退订函数且不向页面暴露原始 `IpcRendererEvent`。

### 3.2 强制改密的服务端强制性（第 5.2、7.1 节）✅ 一致

强制改密**不是**前端隐藏按钮：`src/main/auth-guard.ts` 的 `protectedHandle` 在业务 handler 之前调用 `requireAuthenticatedSession`，后者仅放行 `status === 'authenticated'`；`password-change-required` 抛 `PASSWORD_CHANGE_REQUIRED`，`unauthenticated` 抛 `UNAUTHENTICATED`，且守卫位于 `toMutationResult` / 导入导出 `result` 包装之外，认证错误不会被吞成普通校验失败。

受保护通道清点：`src/main/goods.ts` 9 个 + `src/main/goods-transfer.ts` 5 个，全部经 `protectedHandle` 注册；主进程内 `ipcMain.handle` 仅剩 `auth.ts` 的 4 个认证通道和 `auth-guard.ts` 的统一包装入口，无遗漏的业务裸通道。

### 3.3 会话失效（第 5.1、5.3 节）✅ 一致

会话为主进程内存 `Map<webContentsId, SessionRecord>`，键为 `event.sender.id`，记录含 `randomUUID()` 生成的 ID、`passwordVersion`、`createdAt`。失效条件全部实现：主进程退出、sender 销毁（`destroyed` 监听）、主动退出、其他会话改密致 `password_version` 递增、`record.passwordVersion` 与库中当前版本不一致（`current()` 校验并清理）。

改密流程符合 5.3 节：`BEGIN IMMEDIATE` 事务内重读账号、以改密前 `password_version` 乐观并发校验、提交成功后才删除并通知其他会话、当前 session 保留并轮换私有 session ID、返回 `authenticated`。`src/renderer/src` 中 `localStorage` / `sessionStorage` / `document.cookie` / `indexedDB` 全无引用，渲染进程不持有任何持久化令牌。

### 3.4 无明文密码落盘 ✅ 一致（直接读盘验证）

除 `src/main/migrations/012-create-auth-user.ts` 内唯一授权的初始密码常量外，源码无明文密码；数据库只存 scrypt 哈希。用独立探针在真实 SQLite 文件上验证：

```
row_count            = 1
username             = admin
must_change_password = 1
password_version     = 1
hash_prefix          = scrypt$v=1$N=32768$r=8$p=1
salt_b64url_len      = 22
key_b64url_len       = 86
hash_contains_plain  = false
idempotent_row_equal = true
db_file_bytes        = 12288
db_file_has_plaintext= false
db_file_has_admin    = true
```

即：单行账号、哈希格式与设计 4.2 节一致（16 字节随机盐 / 64 字节派生键）、重复执行迁移不改变该行、**数据库文件中不含明文密码字节**（`admin` 仅为用户名，属预期）。

### 3.5 其他关键项 ✅ 一致

- 迁移 12 使用 `INSERT ... ON CONFLICT(id) DO NOTHING`，且不在启动路径上重复执行；`schema_migrations` 最高版本断言已全部更新为 12。
- 登录失败统一返回「用户名或密码错误」；账号不存在时对 `DUMMY_PASSWORD_HASH` 做等代价派生，降低用户枚举的时序差异。
- `ims-image://` 协议在解析文件名前检查认证状态，无会话时返回 401。
- `AuthGate` 先订阅 `onSessionChanged` 再调用 `getSession`，并用修订号忽略晚到的旧响应；启动查询失败保持锁定并提供重试，不默认放行工作区。
- `LoginPage` 预填 `admin`、密码为空，`autoComplete` 分别为 `username` / `current-password` / `new-password`；`ChangePasswordPage` 无跳过入口，页面提供「退出登录」。

## 4. README 与发布说明同步核对

已确认并补齐：

| 位置 | 状态 |
| --- | --- |
| README「登录与首次改密」章节 | 已存在（默认账号、初始密码、8–128 位新密码、scrypt 哈希、进程内会话、重启需重新登录、改密撤销其他会话）——**无需改动** |
| README SQLite 章节 `auth_user` 表说明 | 已存在——**无需改动** |
| README 迁移版本历史段落 | **原先缺迁移 12 条目**，本次补写：新增 `auth_user` 表、幂等创建唯一 `admin`、旧库升级后不覆盖已改密码与强制改密标记 |
| 回滚/发布说明 | **原先缺失**，本次按设计第 12.5、12.6 节补写：迁移后直接回滚到 v11 旧构建会拒绝启动，需恢复升级前数据库备份或改发支持 v12 的构建，恢复备份会丢失备份之后的业务变更 |

发布说明当前以 README 承载，仓库无独立 CHANGELOG 文件；本次未新增 CHANGELOG，避免引入与既有约定不符的结构。

## 5. 验收结论

### 5.1 可发布

`pnpm test` 93/93、`pnpm run typecheck`、`pnpm run test:ui` 49/49、`pnpm run test:pdf` 5/5、`pnpm run build` 全部以真实输出通过；实现与设计文档在字段契约、服务端强制改密、会话失效、无明文落盘四个方面逐条一致；上游安全审查结论 approve 的 M1/S1/S2 三项非阻断发现均无回归。

**结论：可发布。** 集成分支已打 tag 标记交付，未合并到 `main`，等待人工确认。

tag：`v0.8.0`（附注标签），指向 `ims/auth-integration` 的发布提交；版本号按仓库既有约定由 `chore(release): X.Y.Z` 提交同步递增 `package.json`（本次为 0.7.1 → 0.8.0，本次变更为新增登录功能，属 minor 递增）。

### 5.2 需修复项清单

**阻断项：无。**

非阻断项（不阻断发布）：

| 编号 | 级别 | 说明 | 处置 |
| --- | --- | --- | --- |
| M1 | Minor | `ims-image` 协议用应用级 `hasAuthenticatedSession()`，非按请求 `webContents` 绑定；未认证窗口理论上可请求已知 UUID 的图片 | 已在设计文档 7.2 节显式记录该折中与残余风险；实际可利用性依赖 UUID 不可猜测 |
| S1 | Suggestion | 登录无失败限速 | 威胁模型明确本地单用户场景，接受；若将来加锁屏再考虑退避 |
| S2 | Suggestion | 迁移 012 重复执行时白算一次 scrypt（约 50–100ms） | 启动影响可忽略 |

另记录一项已闭合但需留痕的过程问题：`cea353a` 曾因工作树与分支被回收而从仓库对象库丢失（见 1.1 节），已从 kanban 工作区仓库找回并合入，避免了以「缺陷已修复」的说法掩盖实际未集成的风险。

## 6. 发布与回滚说明（供人工确认时参考）

1. 迁移 12 是加法式升级，无需用户手工配置；升级前按既有流程备份 `ims-local.db`。
2. 会话不落盘，每次应用重启需要重新登录，这是预期行为。
3. 已改密用户升级后不受影响；后续小版本继续沿用其新密码。
4. 迁移后直接回滚到 v11 旧构建会拒绝启动，不能声称无缝降级；回滚需停止应用并恢复升级前备份，或发布支持 v12 的修复构建；恢复备份会丢失备份之后的业务变更。
5. 发布 tag 位于集成分支 `ims/auth-integration`，尚未合并到 `main`，等待人工确认后再合并。
