# 认证实现安全审查报告（t_3c05904f）

- 审查对象：`wt/t_d55e83e1` @ `c995d7d`（含后端 `5cf30df`、前端 `b349989`、QA `c995d7d`）
- 基线：`main` @ `788f69b`
- 结论：**通过（approve）** — 未发现严重或高优先级问题

## 核对清单结论

| 检查项 | 结论 | 证据 |
| --- | --- | --- |
| 密码哈希算法与参数 | ✅ | `src/main/password.ts:5` scrypt N=32768/r=8/p=1、16 字节随机盐、64 字节派生键、格式正则整体锚定、`timingSafeEqual` 定长比较 |
| 默认凭据初始化 | ✅ | `src/main/migrations/012-create-auth-user.ts:20-26` 单行 admin + `INSERT ON CONFLICT DO NOTHING`，重复迁移不重置已改密码（测试覆盖） |
| 强制改密服务端强制 | ✅ | `src/main/auth.ts:181-189` `requireAuthenticated` 仅放行 `authenticated`；`password-change-required` 抛 `PASSWORD_CHANGE_REQUIRED`，全部 9 个 goods + 5 个 goods-transfer IPC 经 `protectedHandle` 守卫，测试断言业务副作用为 0 |
| 会话固定 | ✅ | 会话为 `randomUUID()` 主进程内存记录（`auth.ts:63-74`），登录即替换旧记录，无可预测的会话标识，无 Cookie/持久令牌 |
| 会话失效 | ✅ | 会话绑定 `password_version`（`auth.ts:76-84`）；改密事务内版本乐观校验（`auth.ts:141-159`），成功后撤销其他窗口会话并推送 `unauthenticated`；并发改密仅一人成功（测试覆盖） |
| Cookie/令牌配置 | ✅ N/A | 无 HTTP 表面，纯 IPC；窗口 `contextIsolation: true, nodeIntegration: false, sandbox: true`（`src/main/index.ts:33-38`） |
| CSRF 防护 | ✅ N/A | 无跨站请求表面；渲染进程仅能通过 preload 暴露的桥调用 |
| 敏感信息日志 | ✅ | 人工 grep + 静态扫描测试（`tests/auth.test.mjs:422-443`）：无任何 password/password_hash/sessionId 的 console 输出；登录失败返回统一"用户名或密码错误"，账号不存在时走 DUMMY 哈希做等时代价派生（`auth.ts:105`）防枚举时序差异 |
| 错误信息泄露 | ✅ | 登录错误统一泛化；受保护 IPC 异常带 `UNAUTHENTICATED:` 前缀但渲染层不展示原文（`App.tsx:85-88` 使用固定文案） |
| 初始化竞态 | ✅ | `src/main/index.ts:56-63`：`initializeDatabase` → `registerAuthHandlers` → 守卫注册 → `createWindow()`，全部同步先于窗口加载；`getActiveService` 不可能未初始化 |
| 前端绕过路径 | ✅ | AuthGate 仅做 UI 门控；真实边界在主进程：goods/goods-transfer 全部通道 `protectedHandle`，ims-image 协议 401 检查，登录/改密页不渲染任何货品数据 |
| 改密后初始密码不可再用 | ✅ | `tests/auth.test.mjs:217,224,383-385`：`verifyPassword('1234546', 新哈希) === false` 且登录拒绝；轮换测试确认全部旧密码失效 |
| 明文密码落盘 | ✅ | 哈希仅存 SQLite；源码中唯一明文初始密码常量在迁移文件内（测试白名单授权）；渲染进程 JSON 不含 password_hash/sessionId |

## 发现（均为 Minor / Suggestion，不阻断）

### M1 — ims-image 协议使用全局会话检查而非按窗口绑定（Minor）
- 位置：`src/main/goods-images.ts:37`（`hasAuthenticatedSession()`）
- 说明：图片协议判断"存在任意一个完全认证的窗口"即放行，而非校验发起请求的 webContents。若窗口 A 完全认证、窗口 B 处于强制改密/未登录状态，B 理论上可直接请求 `ims-image://local/<uuid>.<ext>`。实际可利用性很低：文件名是不可猜测的 UUID，且登录/改密页面不接触货品数据、拿不到文件名。
- 注：`protocol.handle` 的回调拿不到请求方 webContents，按窗口绑定需要改用带令牌的 URL 或会话级协议注册，工程代价大于收益。建议在 `docs/superpowers/specs/2026-10-28-single-user-auth-design.md` 7.2 节显式记录该折中（当前文档措辞易被读作按边界拒绝）。

### S1 — 登录无失败限速（Suggestion）
- 位置：`src/main/auth.ts:94-114`
- 说明：IPC 登录无尝试次数限制/退避。威胁模型（设计文档第 1 节）明确本功能只保护应用界面边界、不等同磁盘加密，本地单用户场景下风险可接受；若未来加锁屏/防儿童乱按场景，可考虑指数退避。不强制。

### S2 — 迁移 012 重复执行时白算一次 scrypt（Suggestion）
- 位置：`src/main/migrations/012-create-auth-user.ts:26`
- 说明：`hashPasswordSync('1234546')` 在参数求值阶段总会执行（约 50–100ms），即使行已存在。可先 `SELECT` 再决定是否插入。启动性能影响可忽略，仅提一句。

## 测试核查

- 自验运行：`pnpm test` 93/93 通过、`pnpm run typecheck` 通过（在 `wt/t_d55e83e1` 工作树实跑）。
- 测试质量：断言具体（哈希格式、版本号、逐字段错误码、副作用计数、静态扫描），含并发改密、轮换失效、边界长度 7/8/128/129、纯空白用户名、迁移幂等等负面场景，覆盖完整。
- 既有缺陷 D1（箱规浮层 800×500 重叠）与认证无关，已另立 t_63eef341。

## 残余风险

- 拥有操作系统数据目录的人仍可直接读取 SQLite/图片（设计文档明确的威胁边界外）。
- 上述 M1 的跨窗口图片读取为理论路径，依赖 UUID 文件名不可猜测这一前提。
