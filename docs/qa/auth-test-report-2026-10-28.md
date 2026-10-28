# 单用户认证自动化测试报告（QA）

- 日期：2026-10-28
- 分支：`wt/t_d55e83e1`（合入后端 5cf30df + 前端 b349989，基线 788f69b）
- 环境：macOS 26.6.2，Node 24（fnm），pnpm 12.14.0，Electron 44.9.0
- 结论：**通过（认证范围）**。认证验收标准全部有自动化证据；发现 1 个既有（非本次改动）UI 定位缺陷，记录于文末，未修复。

## 执行结果汇总

| 命令 | 结果 |
| --- | --- |
| `fnm exec --using=24 corepack pnpm test` | **93/93 通过**（本次新增 4 个认证测试，原 89） |
| `fnm exec --using=24 corepack pnpm run typecheck` | 通过 |
| `fnm exec --using=24 corepack pnpm run build` | 通过（main/preload/renderer） |
| `fnm exec --using=24 corepack pnpm run test:pdf` | 5/5 通过 |
| `fnm exec --using=24 corepack pnpm run test:ui` | 28 项通过（含 6 个真实 Electron 认证场景），随后止于既有箱规浮层断言失败（见缺陷 D1） |

## 验收标准 → 证据映射

| # | 验收标准 | 优先级 | 证据（测试） | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 默认用户仅初始化一次，初始密码可登录 | 高 | `migration 12 creates one salted admin and never resets it when repeated`（唯一行、CHECK 约束、重复迁移/显式 up 不改数据、哈希格式、verifyPassword('1234546')=true）；`default admin hashes use independent random salts` | 通过 |
| 2 | 错误用户名或密码被拒绝 | 高 | `login uses generic credential failures…`（错误用户名/错误密码同报 `INVALID_CREDENTIALS`，不区分）；`whitespace-only usernames never authenticate`（空/纯空白→`INVALID_INPUT`） | 通过 |
| 3 | 首次 admin/1234546 登录后被强制改密 | 高 | 同上登录测试（首登返回 `password-change-required` 并广播）；UI：`invalid credentials stay on login and the first valid login forces password change` | 通过 |
| 4 | 未改密无法绕过限制 | 高 | `IPC guard rejects unauthenticated and password-change-required calls before business side effects`（业务副作用计数为 0）；UI：`initial screen requires login without mounting or requesting the catalog`、`password change validates input and enters the workspace only after success`（含直接业务 IPC 被真实主进程拒绝） | 通过 |
| 5 | 新密码可登录，旧密码与初始密码均失效 | 高 | `successful password change keeps the current session…`（1234546 拒绝、新密码通过）；新增 `successive rotations invalidate every earlier password…`（p0→p1→p2 后 p0、p1 均 `INVALID_CREDENTIALS` 且哈希验证失败，password_version=3） | 通过 |
| 6 | 重复启动/刷新不重置密码 | 高 | 迁移幂等断言（改密后重复 `createAuthUser`/`runMigrations` 数据不变，出现在 3 个测试中）；UI：`logout, old-password rejection, new-password login and session invalidation follow auth state`（reload 保留进程内会话） | 通过 |
| 7 | 登出及会话失效行为正确 | 高 | `logout is idempotent, destroyed senders lose sessions…`（幂等退出、destroyed 事件清理）；轮换测试（改密使旧版本会话失效并收到 `unauthenticated` 广播）；UI 会话失效跳转 | 通过 |
| 8 | 无明文密码存储或敏感日志 | 高 | 迁移测试（哈希不含 `1234546`，scrypt 格式）；preload 测试（响应不含 sessionId/password_hash）；新增 `auth sources never log passwords, session ids or the initial password`（静态扫描全部 src：console.* 不得输出 password/session 字段；除迁移 012 外不得内嵌初始密码明文） | 通过 |
| 9 | 边界与健壮性（QA 补充） | 中 | 新增 `password length boundaries…`（新密码 7 拒/8 收/128 收/129 拒；登录密码 129 拒）；`password hashes reject malformed or unsupported encodings`；`interleaved password changes cannot overwrite a newer password version`（并发改密乐观锁） | 通过 |

## 本次新增测试（tests/auth.test.mjs，+4）

1. **密码长度边界 8/128/129**：7 位新密码拒绝且账号数据不变；8 位与 128 位可改可登；129 位登录与改密均 `INVALID_INPUT` 且不产生会话。
2. **连续轮换失效**：p0→p1→p2 后初始密码与第一个新密码均拒绝；早期会话被 password_version 失效并收到下线广播；重复迁移仍保留；最终密码可登录。
3. **纯空白用户名**：`''`、`'   '`、`'\t'` 拒绝，`'admin '`（尾部空格裁剪）仍接受。
4. **敏感信息静态扫描**：遍历 `src/**`，断言无 console 输出密码/会话标识，除迁移 012 外无初始密码明文。

## 缺陷记录（发现未修复）

### D1（既有，非认证回归）箱规建议浮层在 800×500 视口与输入框重叠

- **现象**：`pnpm run test:ui` 中 `carton size suggestions…` 场景在 `window.setContentSize(800, 500)` 时断言失败（`tests/catalog-ui.electron.cjs:1118`）：浮层 `top=265` 高于输入框 `bottom=279`，重叠 14px，违反"浮层与输入框至少间隔 4px"的断言。
- **复现**：失败几何数据 `{"left":239,"right":397,"top":265,"bottom":420,"inputTop":241,"inputBottom":279,"viewportWidth":800,"viewportHeight":500}`（全量见 /tmp/test-ui-run.log）。
- **归属确认**：同一断言与失败语义存在于基线 788f69b（该文件第 989 行附近，由 `edd067f !8 feat(goods): suggest existing carton sizes` 引入），前端任务亦在 scratch 基线原样复现。与认证改动无关。
- **影响**：短视口下箱规建议菜单遮挡输入框，用户可读性受损；不影响认证功能。
- **建议**：交 `fullstack` 处理 CartonSizeInput 浮层定位（视口高度不足时应上翻或随 dialog 滚动），不在本 QA 任务范围内修复。

## 覆盖说明与残余风险

- **真实进程重启持久化**：以数据库层机制验证（迁移幂等 + password_version），未做"杀进程→重开应用"级端到端；会话本为进程内内存设计，重启后需重新登录属预期行为。
- **多窗口真实 Electron 改密互踢**：以 FakeSender 双会话覆盖（含广播断言），未在真实双 BrowserWindow 下重放；主进程实现与通道无关，风险低。
- **D1 修复后**需重跑完整 `pnpm run test:ui` 确认全绿。

## 交付物

- 测试改动：`tests/auth.test.mjs`（+4 测试，93/93 通过）
- 本报告：`docs/qa/auth-test-report-2026-10-28.md`
