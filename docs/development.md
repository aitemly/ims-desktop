# 安装与开发

## 技术栈

- Electron + React + TypeScript
- electron-vite
- SQLite（Electron 内置 Node.js 的 `node:sqlite`）
- electron-builder

## 环境要求

- Node.js 24 LTS
- pnpm
- 推荐使用 fnm 管理 Node.js 版本

## 安装与开发

```bash
fnm use
pnpm install
pnpm run dev
```

常用命令：

```bash
pnpm run typecheck
pnpm test
pnpm run test:contract
pnpm run test:ui
pnpm run test:app-storage
pnpm run test:adapter
pnpm run test:adapter:real
pnpm run test:adapter:desktop
pnpm run test:local-service
pnpm run test:local-service:isolated
pnpm run build
pnpm run start

## 独立本地服务包（@ims/local-service）

业务存储、迁移、图片文件与本地事务已抽取至 `packages/local-service`。纯 Node 独立运行示例：

```bash
pnpm run test:local-service
pnpm run test:local-service:isolated
node packages/local-service/src/cli.ts verify --data-dir /tmp/my-ls-demo
node packages/local-service/src/cli.ts seed --count 30 --data-dir /tmp/my-ls-demo
node scripts/seed-goods.mjs --count 100 --data-dir /tmp/my-seed-data
```

`scripts/seed-goods.mjs` 已不再使用 Vite SSR 或 Electron 打桩，直接调用 `@ims/local-service`；默认写入新建的系统临时目录（打印路径），只有显式传 `--data-dir <path>` 或 `--use-default-app-data` 才写入指定/默认应用目录。

## 独立 UI（浏览器预览）开发、构建与测试

自前后端分离 Task 03 起，业务界面位于 workspace 包 `apps/ui`（`@ims/ui`），组件通过 `AdapterProvider` 注入 `AdapterClient`，不访问 `window.*Api`：

- `src/renderer/` 仅保留桌面薄绑定入口（`main.tsx` 与 `desktop-adapter.ts`），桌面 preload、通道和 CSP 不变。
- `packages/mock-service`（`@ims/mock-service`）提供纯内存的契约实现（货品/库存/撤销/分页、设置与应用锁、数据源切换与预检查、导入导出预览、状态订阅推送）。
- `apps/ui/src/browser/` 是浏览器独立入口，负责装配内存 Mock 和浏览器文件能力（Blob 下载导出、`<input type="file">` 读取 CSV 导入），不读取任何桌面凭据或本机用户数据目录。

浏览器 Mock 导入导出使用显式标记的 `.csv` / `.html` 模拟文件，不伪造二进制 Excel 或 PDF；更新模块始终报告 `supported: false`，不伪造可安装更新。

常用命令：

```bash
pnpm run dev:ui           # 启动浏览器 Mock UI 开发服务器（127.0.0.1:5180）
pnpm run build:ui         # 在零 Node 全局类型检查下独立构建浏览器产物 apps/ui/dist
pnpm run test:ui:browser  # 构建后在不挂 Preload 的 Electron 窗口中通过 loopback HTTP 驱动真实 DOM E2E
pnpm run test:ui:isolated # 在只有 contracts/mock-service/ui 三包的隔离目录安装依赖并验证独立构建（不含 Electron）
```

浏览器预览可用 URL 参数切换场景：`?scenario=empty`（空目录）、`?scenario=remote-unavailable`（活动源为远端但远端不可用，展示无服务隔离页并可切回本地）。`test:ui` 保持原有 Electron 生产构建语义，不受浏览器入口影响。

`mock.html` 和 `vite.mock.config.mjs` 作为兼容入口保留（加载同一个类型化浏览器入口），不再手写 `window.*Api`。
```

`build` 会先执行类型检查，再构建主进程、预加载脚本和渲染进程。`start` 使用生产构建启动应用。

`test:adapter` 运行四装配（本地/远端/双源/无源）路由与切换屏障、远端会话适配器单元测试（`tests/adapter.test.mjs`）。`test:adapter:real` 针对真实 `ims-service`（Docker PG18）验证会话适配器、双源隔离与服务端吊销 Token 后的 401 不回退。`test:adapter:desktop` 构建后在真实 Electron 窗口中通过 `bootstrapMainServices({ enableRemoteDataBackend: true })` 内部装配连接真实 `ims-service` 做双源切换 E2E。

内部验证环境变量：`IMS_ENABLE_REMOTE_DATA=1` 使 `src/main/index.ts` 装配内部远端业务后端（默认未设置时正式生产行为不变，远端仍不可切换）；`IMS_LOCAL_SERVICE=disabled` 为纯远端装配（不注入本地后端）。两者仅供内部构建与验收使用。

本地服务子进程相关新增验证命令（均在隔离临时目录运行，不读取真实业务数据）：
- `pnpm run test:local-process`：构建后使用真实 Electron `utilityProcess` 子进程运行 11 个端到端场景（握手与懒开库、并发读写与 UI 响应、按 requestId 取消读、写超时 OUTCOME_UNKNOWN 与切换屏障、分块大图导入与 `previewHandle`、崩溃丢弃预览缓存、写入中崩溃单写者恢复/撤销清空/UI 草稿保留与重查、窗口重开、停机排空与重复停机幂等、`beforeInstall` 阻止与恢复、停机超时强杀恢复与纯远端零子进程停机）。
- `pnpm run test:local-service:asar`：执行 `electron-builder --dir` 打包并直接启动 `.app` 二进制（通过 `HOME`/`CFFIXED_USER_HOME` 指向临时家目录隔离用户数据，并断言真实默认库 mtime 不变），用 CDP 验证 ASAR 内子进程模块/chunk/`exceljs`/`node:sqlite` 解析、图片与业务读写、子进程崩溃恢复、优雅退出回收无僵尸与业务库重开、主进程被 SIGKILL 后子进程 disconnect 自清理。
- `pnpm run bench:local-process`：同 Task 01 基准数据集与采样口径测量生产 Utility Process 链路性能（含主进程+子进程总 RSS）。

`test:app-storage` 构建后通过独立 Electron 子进程验证应用存储与本地业务库分离（纯远端装配零业务文件创建、旧库锁迁移、业务库损坏后应用锁与设置/远端配置仍可用、迁移后应用库丢失保持锁定不回退）。

`test:ui` 构建后使用 Electron 隔离窗口验证分页、滚动加载、拖动多选、当前页全选、右键批量删除与撤销、不同窗口尺寸、字段选择、导出预览、取消保存、Excel/PDF 文件生成及导入校验和确认。测试使用临时数据库，截图、生成文件和结果保存在命令输出的临时目录中。

`test:contract` 是显式的跨仓库集成测试：需要 Rust 工具链和项目 Compose 的 `ims-infra-postgres`（`127.0.0.1:55432`），会临时构建 `ims-service`、创建独立测试数据库和临时账号并启动服务，验证 `RemoteGoodsDataAccess`、图片上传读取、`RemoteImageResolver` 鉴权图片下载和乐观锁冲突。结束后会停止进程并删除临时数据库与目录。常规 `pnpm test` 不启动外部服务，只运行本地/远端共享契约和适配器单元测试。

应用仅允许一个实例运行。再次启动时，次要进程会退出，主实例会恢复并聚焦已有窗口；渲染页面加载失败时，应用会销毁不可用窗口并以失败状态退出。

## 变体构建与纯远端物理剥离验证（Task 09）

```bash
# 类型检查（含纯远端 tsconfig.remote-only.json，其编译清单不含 @ims/local-service）
pnpm run typecheck
pnpm run typecheck:remote-only

# 四个独立桌面入口构建（产物均写入 out/main/index.js，按需带 local-service-child）
pnpm run build              # 标准入口 src/main/index.ts
pnpm run build:dual-source  # 双源验证入口 src/main/entries/dual-source-main.ts
pnpm run build:remote-only  # 纯远端入口 src/main/entries/remote-only-main.ts（不生成子进程入口）
pnpm run build:no-source    # 无源验证入口 src/main/entries/no-source-main.ts（不生成子进程入口）

# 物理排除本地包冷安装、独立 UI/桌面包与 ASAR 内容检查（无需 Docker/Rust）
pnpm run test:pure-remote:package

# 端到端：自动先执行上面的物理缺包打包（或传 --package-result 复用），启动临时 Postgres + 真实 ims-service 验证三份证据
pnpm run test:pure-remote:e2e
```

说明：
- 纯远端/无源/双源构建仅验证入口与边界，`out/` 每次构建会覆盖；开发或跑标准 Electron 测试前执行一次 `pnpm run build` 恢复标准产物。
- 自动化测试在未签名临时打包 `.app` 上通过环境变量 `IMS_REMOTE_SESSION_PERSISTENCE=memory` 显式使用产品既有的“仅内存会话”降级策略，避免 macOS Keychain 对临时签名应用弹出同步授权框阻塞主进程。生产默认（不设置该变量）仍使用 `safeStorage` 钥匙串加密持久化。
- 纯本地数据库单测夹具集中在 `tests/helpers/in-process-local.ts`（生产代码与边界检查禁止引用）；`src/main` 中不再有任何同进程业务库单例。

## 测试公共工厂与生产入口冒烟（Task 10）

- `tests/helpers/test-server.mjs` 的 `createTestViteServer(overrides?)`：公共 Vite SSR 测试服务器工厂（统一关闭 HMR/WS/watch、固定根目录与 `appType: 'custom'`，合并各测试覆盖项），已有 19 个单元测试文件从手写 `createServer` 样板迁入。
- `tests/helpers/local-test-assembly.mjs` 的 `createLocalTestAssembly(options)`：公共本地测试装配工厂，接收一个 `LocalService` 实例与 `load` 函数，通过真实模块一次性创建并注册 Auth/Settings/Goods/DataSource/Transfer Handler（支持 `registerIpcHandlers: false` 纯后端模式与显式 `inspectorFactory`/`loadImage`/`importTemplate`）。`tests/goods.test.mjs` 的主装配已迁入该工厂。
- 纯本地实例夹具在 `tests/helpers/in-process-local.ts`（仅供纯本地单测）；真实 `ims-service` 临时库启停与 HTTP 助手在 `tests/helpers/real-ims-service.mjs`；CDP/隔离家目录驱动在 `scripts/lib/cdp-e2e-helpers.mjs`。
- **产品实际入口桌面冒烟**：`pnpm run test:production-smoke`（脚本 `scripts/verify-production-smoke.mjs`）对 standard / remote-only / dual-source / no-source 四个变体分别构建，随后直接以 `out/main/index.js` 真实入口启动 Electron（走 `runDesktopApplication` 与各生产装配工厂，**零手工注册 Handler**），通过真实窗口 Preload Bridge 验证全部关键 IPC 通道无 `No handler registered`、本地 CRUD/导出与重启持久化、纯远端无本地子进程、无源 `active: null` 门禁均符合预期，结束后自动恢复标准 `out/` 构建。
- **回退演练**：`pnpm run test:rollback-drills`（同时包含在 `pnpm test` 中，`tests/rollback-drills.test.mjs`）覆盖：配置首次迁移写入失败回滚原库哈希不变与重试恢复、`password_version` 保留、配置分离后改密码重启不复活旧业务库密码、全连接关闭后的整目录离线备份兼容恢复（不混用半套快照）、超版本业务 schema 拒绝降级写库。另有子进程异常演练见 `test:local-process`（或别名 `test:utility`）。
- 计划建议命令别名：`pnpm run test:utility` → `test:local-process`；`pnpm run test:desktop:remote-only` → `test:pure-remote:e2e`。打包产物验证命令：`pnpm run test:release-artifacts`。
