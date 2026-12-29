# 契约与依赖边界

> 状态：截至前后端分离 Task 09（2026-12-29），`src/shared/*` 兼容转发目录已删除，所有代码统一引用 `@ims/contracts`（纯契约）与 `src/main/ipc/channels.ts` / `src/preload/bridge-types.ts`（桌面通信层）。

## 包与调用关系

仓库根目录通过 `pnpm-workspace.yaml` 纳入 `packages/*`。根目录 `package.json` 继续持有应用版本、发布脚本与 Electron 打包入口。

- `apps/ui`（`@ims/ui`）：React 业务组件、Provider、纯表单 DTO/错误模型与浏览器独立入口。业务组件仅依赖 `@ims/contracts` 与包内模块，通过 `useAdapter()` 获取注入的客户端。
- 宿主应用配置存储（`src/main/app-storage/` 与 `src/main/bootstrap.ts`）：纯 Node 应用配置存储与一次性兼容迁移，启动只初始化 `ims-app.db`；`bootstrapMainServices` 为 `src/main/index.ts` 与集成测试共用的生产装配入口，支持 `enableLocalService: false`（或环境变量 `IMS_LOCAL_SERVICE=disabled`）纯远端装配。平台存储边界：`DataSourcePersistence` 由应用库存储实现并注入 `DataSourceManager`，`AuthService`/`SettingsService`/`RemoteConnectionConfigStore` 均显式注入 `ims-app.db` 连接，`UpdateService.getAutoCheck` 读取 `ims-app.db`。
- `packages/mock-service`（`@ims/mock-service`）：纯内存契约实现，无 Node/Electron/React/`window` 依赖；通过文件平台回调注入浏览器下载/文件选择能力。
- `packages/contracts`（`@ims/contracts`）：
  - 纯类型、纯常量与纯函数，包含业务模型（`Goods` 等 UI DTO 与 `GoodsRecord`/`ColorRecord` 存储行类型分离）、`ApiResult`/远端/迁移/导入导出等结果类型、结构化 `ContractError`/`ContractResult`、能力声明 `ServiceCapabilities`、事件名 `AdapterEventMap` 与订阅管理 `createSubscriptionGroup`。
  - 客户端接口：业务侧 `GoodsClient`/`GoodsTransferClient`/`DataSourceClient`/`MigrationClient` 组成 `BusinessClients`；平台侧 `AuthClient`/`SettingsClient`/`RemoteClient`/`UpdateClient`/`RuntimeClient` 组成 `PlatformClients`；根对象 `AdapterClient` 供后续 UI Provider 注入。
  - 错误/结果转换：`stripIpcErrorPrefix`、`toContractError`、`fromApiResult`、`fromRemoteResult`、`fromTransferResult`、`fromGoodsMutationResult`、`fromGoodsUndoResult`、`fromMigrationResult`、`toApiFailure`、`runAsContractResult`。统一产出 `{ code, message, outcomeKnown }`，使 UI 逐步不再依赖 IPC 前缀和中文提示子串；写入结果未知（`OUTCOME_UNKNOWN`）恒为 `outcomeKnown: false`。
  - 不依赖 Electron、Node 内置模块、React 或 `window` 全局；`tsconfig.json` 固定 `"lib": ["ES2022", "DOM"]`、`"types": []`、`"typeRoots": []` 隔离环境全局类型。

## 桌面通信层（不属于业务契约）

- `src/main/ipc/channels.ts`：全部 8 组 `*_CHANNELS` 常量（42 个 invoke 通道名 + 7 个推送通道名的常量表），纯字符串常量，供 Main 与 Preload 使用。
- `src/preload/bridge-types.ts`：将窗口 `*Bridge` 类型直接定义为对应 `*Client` 的类型别名；`src/preload/index.ts` 仍按原有顺序暴露 9 个 `window` key，行为不变。
- 旧 `src/shared/*` 转发入口已于 Task 09 物理删除，边界检查器对所有受检文件禁止 `src/shared` 导入（`legacy-shared` 违规）。颜色中文名纯工具函数保留在 `apps/ui/src/model/color-names.ts`（以及本地服务包内部的同名实现）。

构建时 `electron.vite.config.ts` 的 `externalizeDepsPlugin({ exclude: ['@ims/contracts'] })` 会把契约代码打包进 `out/main` 与 `out/preload`，打包应用不依赖外部 `@ims/contracts` 运行目录。

## 依赖方向检查

命令（在 `repos/ims-desktop`）：

```bash
pnpm run typecheck         # 根 tsc + contracts / mock-service / @ims/ui 各自零 Node 全局类型的隔离编译
pnpm run test:boundaries   # 边界检查 CLI + 正反例自检测试
pnpm run build:contracts   # tsc -p packages/contracts/tsconfig.build.json（.ts 导入重写为 .js，输出 packages/contracts/dist）
```

边界规则（实现于 `scripts/lib/boundary-check.mjs`，基于 `@babel/parser` AST，区分类型引用与运行时依赖）：

| 区域 | 禁止内容 |
| --- | --- |
| `packages/contracts/**` | `electron`/`electron-updater`、Node 内置模块（`node:*` 与内置名）、`React`、后台/适配器包、越界导入包外源码、非字面量动态导入、`/// <reference>` 到 Node/外部路径、`process`/`Buffer`/`window` 等全局标识符与 Node 类型引用 |
| `src/renderer/**`（桌面渲染薄入口 `desktop-shell`） | 禁止 `electron` 与 Node 内置模块导入、禁止注入 `@ims/mock-service`、相对导入只允许引用本目录与 `src/preload/bridge-types.ts`；仅 `src/renderer/src/desktop-adapter.ts` 允许读取 `window.*Api`/`window.runtime` |
| `apps/ui/src/**`、`packages/ui/src/**`（`ui-workspace`） | 禁止 `electron`/Node/后台导入、严格禁止任何 `window.*Api`/`window.runtime` 访问（必须注入客户端）；禁止越界相对导入包外源码；仅 `apps/ui/src/browser/**` 可导入 `@ims/mock-service` |
| `packages/mock-service/src/**` | 禁止 `electron`、Node 内置模块、`react`/`react-dom`、UI/后台包与包外相对源码导入、Node 类型与 `window`/`process` 等环境全局引用 |
| `src/main/adapter-remote/**`、`packages/adapter-remote/**` | 禁止导入 `node:sqlite`、本地业务库单例/本地 `goods` 实现与业务迁移、`local-service` 包（远端适配器不触达本地存储） |
| `src/main/app-storage/**` | 禁止导入 `electron`、本地货品/导入实现、`goods-transfer`、本地业务迁移与 `@ims/local-service` 包 |
| 纯远端公共模块（`src/main/image-protocol.ts`、`src/main/desktop-runner.ts`、`src/main/goods.ts`、`src/main/remote-only/**`、`src/main/entries/remote-only-main.ts`、`src/main/entries/no-source-main.ts`） | 禁止以任何形式（含 `import type`）引用 `@ims/local-service`、`src/main/local-process/`、`bootstrap.ts`、本地数据库/导入/迁移实现或测试夹具（边界区 `remote-only-host`） |
| `packages/local-service/src/**`（已落地的 `@ims/local-service` 包） | `electron`、`react`/`react-dom`、`src/main/**` 主进程实现、`adapter-remote` 实现、`window` 全局；允许 `node:*` 内置模块 |
| `packages/adapter-remote/**` | `node:sqlite`、直连 `local-service` |

## 本地服务包独立运行与隔离验证

- 包入口与 API：`packages/local-service/src/index.ts`（包名 `@ims/local-service`）；独立 Node CLI 在 `packages/local-service/src/cli.ts`。
- `pnpm run test:local-service`：直接以 `node --test` 原生 TS 运行包测试（无 Vite、无 Electron、无 React）。
- `pnpm run dev:local-service -- <init|stats|seed|verify> --data-dir <目录>`：原生 Node CLI（也可直接 `node packages/local-service/src/cli.ts <命令> --data-dir <目录>`）；全部命令执行完自动关闭数据库退出，不监听任何 HTTP 端口。
- `pnpm run test:local-service:isolated`：将 `packages/local-service` 与 `packages/contracts` 复制到临时工作区，安装依赖、运行 `tsc` 生成 `dist/`、在隔离环境执行包测试、运行原生 TS CLI 与编译后的 `dist/cli.js` 以及旧库迁移金额/图片校验，断言工作区不存在 Electron/React。

## 浏览器 UI 独立运行验收

- `pnpm run dev:ui` / `pnpm run build:ui`：浏览器 Mock 入口独立开发与构建（无 Electron preload，不注入桌面 CSP `connect-src 'none'`；桌面 CSP 仍在 `electron.vite.config.ts` 生产构建中保留）。
- `pnpm run test:ui:browser`：在明确无 preload 的 Electron 窗口中通过 loopback HTTP 加载 `apps/ui/dist`，验证无全局 Bridge、列表/新增/编辑/库存/失败保留草稿/真实 CSV 导出下载与导入/无服务隔离页与恢复/更新不伪造。
- `pnpm run test:ui:isolated`：复制 `contracts`、`mock-service`、`ui` 三包到临时目录安装依赖并构建，断言 Electron/exceljs/electron-builder 未安装且无桌面 `src/` 代码。当前实测约 2 秒完成。

## 基线夹具与性能基准复现

- 隔离夹具：`node scripts/build-baseline-fixtures.mjs`（默认在系统临时目录构建并在完成后清理；`--keep` 或 `--out <dir>` 保留）；自动化校验在 `tests/baseline-fixtures.test.mjs` 随 `pnpm test` 运行。
- 性能基准：`pnpm run bench:baseline`（自动先执行生产构建，再用真实 Electron 在临时 `userData` 上测量窗口可交互时间、IPC 列表加载、带图导入/导出和进程树峰值内存；`IMS_BENCH_OUT` 指定 JSON 输出路径）。


### 迁移协调器与导入导出编排边界（Task 07）

- `scripts/lib/boundary-check.mjs` 新增两个显式目录边界：`migration-coordinator`（`src/main/migration/service.ts`）与 `transfer-orchestrator`（`src/main/goods-transfer.ts`）。
  - 迁移协调器只依赖 `LocalMigrationStagingPort` 受限数据接口与远端 HTTP 请求器获取器，禁止导入 Electron、`node:fs`/`node:fs/promises`/`node:path`/`node:sqlite`、本地数据库或本地业务读写实现，禁止调用兼容全局 `getDatabase()`。
  - 导入导出编排只做窗口/来源/generation/有效期令牌管理、文件选择、20 MB 受限读取、Excel/PDF 生成与 Chromium PDF 打印、文件保存对话框；解析、归档限制、图片检查调度、业务校验与事务确认全部通过 `DataSourceManager` 路由到对应数据源实现（Task 08 起本地由子进程内 `LocalService` 承载，宿主经 `createRpcLocalImportTransfer` RPC 调用）。禁止导入 `database`/`goods`/`goods-images`/`goods-import` 或调用 `getDatabase()`。
  - 导出函数 `prepareExportDocument` 强制要求显式传入 `goods`（活动源快照）与 `loadImage`（图片读取器），删除默认读取本地目录的路径。
- 面向进程外的纯数据接口（Task 08 Utility Process RPC 直接复用）：本地迁移端口所有方法与图片读取 `readImageData({ fileName })` 的入参和返回值均为可 `structuredClone` 的数据；带图 Excel 导入在进程外场景走“`inspectImportWorkbookPictures(bytes)` 返回图片字节与定位键 → 宿主/解码端解码取色 → `buildImportPreview({ buffer, current, inspections })` 回传纯数据检查结果”的两阶段纯数据流程，跨进程不传递函数、数据库句柄、窗口或任意文件路径。


### 本地服务 Utility Process 边界（Task 08）

- **子进程入口与构建**：`electron.vite.config.ts` 的 main `rollupOptions.input` 配置多入口，单独构建 `src/main/local-process/child-entry.ts` → `out/main/local-service-child.js`（CJS，共享 chunk 在 `out/main/chunks/`，`@ims/local-service` 内联进该产物；`exceljs` 等纯 Node 依赖由 electron-builder 随 ASAR 一起打包）。`utilityProcess.fork` 默认入口路径经多候选解析定位到应用 `out/main` 同级（生产 `__dirname` 优先），可信 `dataDir` 由宿主 Electron 主进程在 `init` 消息中传入。
- **纯 Node 协议与服务端（`@ims/local-service` 内）**：
  - `rpc-protocol.ts`：协议版本 `LOCAL_RPC_PROTOCOL_VERSION = 1`、显式操作白名单 `LOCAL_RPC_OPERATIONS`（每个操作声明 `kind: 'read' | 'write' | 'meta'`、超时、`maxRequestBytes`、`maxResponseBytes`）、`v8.serialize` 分块编码（>1 MiB 内联阈值切为 2 MiB 块）与带总数/总字节/下标去重/TTL 限制的 `RpcPayloadAssembler`。
  - `rpc-server.ts`：纯 Node 服务端 `createLocalRpcServer({ postMessage, serviceFactory, onExit, ... })`，不依赖 Electron 或 `process.parentPort`（入口 wrapper 注入传输函数）。只接受 `instanceId` 匹配的请求和显式白名单 `op`；持有子进程内 `LocalService` 实例、读取取消 `AbortController` 表、在途写集合、有界导入 `scanCache`（2 个）与预览 `previewCache`（4 个，15 分钟 TTL）。`shutdown` 流程：停止接单 → 取消在途读 → `Promise.allSettled` 排空写 → 关闭本地库并清撤销栈 → 回 `shutdown-ack` 后退出。父进程断开（`process.on('disconnect')`）亦取消读、限时排空写并关库退出，杜绝主进程崩溃后的孤儿写库进程。
- **纯 Node 宿主客户端与监督器**：`src/main/local-process/rpc-client.ts`（边界区 `local-process-rpc-client`，禁止导入 Electron、本地数据库或同进程兜底模块）只依赖注入的 `LocalProcessTransport` 接口与 `dataDir`（宿主适配在 `electron-transport.ts` 用 `utilityProcess.fork` 实现，持续消费子进程 stdout/stderr 管道防堵并在进程退出时清理句柄）。状态机：`not-started | starting | ready | stopping | stopped | crashed | failed` 与独立原因 `reason`（`start-failed`、`crashed`、`protocol-incompatible`、`recovery-failed`、`crash-loop` 等区分上报）。
- **生产装配映射**（`src/main/local-process/runtime.ts` 与 `bootstrap.ts`）：
  - `goods` 后端 → RPC `goods.*`（读操作传 `context.signal` 由客户端按 `requestId` 发 `cancel` 帧，不传 `AbortSignal` 本身；写操作不传 signal）。
  - 本地 Excel 导入 → `import.scan`（子进程归档/结构校验并缓存 Excel 字节）→ 宿主注入的 Chromium 解码器解码缩略图/主色 → `import.buildPreview`（子进程把完整 `inputs` 留在预览缓存，只回传 `previewHandle`、baseline 与预览行）→ `import.confirm { previewHandle, baseline }`（仅句柄与基线跨进程确认）。
  - 本地图片与导出图片读取 → RPC `image.read`；首次迁移本地端口 → `LocalMigrationStagingPort` RPC 代理（所有入参/返回纯数据，协调器 `await` 异步端口）。
  - 崩溃与恢复：进程断开时立即清空待处理读、把已发出的在途写按 `OUTCOME_UNKNOWN` 拒绝，清空当前实例预览/传输缓存并广播状态；只有收到旧子进程 `'exit'` 事件确认进程已终止后才拉起新子进程（生命周期串行链保证任意时刻只有一个写者实例），重启后执行 `control.health { verifyDatabase: true }`（`PRAGMA quick_check` + 重开业务库）核对业务状态。原实例撤销栈随进程消亡，新实例撤销为空。`DataSourceManager.notifyStateChanged()` 触发窗口数据源推送，本地工作区在不改变 `generation`、不重挂载组件的前提下后台重查列表（保留未提交表单草稿）；活动为远端时本地进程失败不影响远端读取。
  - 停机与更新：`MainServicesComposition.closeBusinessDatabase()` / `closeAll()` 均为可等待的 Promise；`UpdateService.beforeInstall` 支持 `async` 并 `await` 子进程 `stop()`，停机失败时阻止 `quitAndInstall`、自动恢复本地子进程供当前仍运行的应用继续使用。生产 `index.ts` 的 `before-quit` 使用 `shutdownStarted`/`shutdownFinished` 双标志拦截重复退出，等待 `closeAll()` 完成后再次 `app.quit()`。
  - 生产主进程**没有任何**打开业务库或本地失败时回退同进程读写路径；`enableLocalService: false`（纯远端）完全不启动本地子进程。


### Task 09：四桌面入口、错误边界与物理缺包验证

- **四个独立桌面入口与构建 mode**（`electron.vite.config.ts` 按 `--mode` 选择 main `rollupOptions.input`）：
  - 标准入口（默认 `--mode production/development`）：`src/main/index.ts` → 调用 `runDesktopApplication`（`src/main/desktop-runner.ts` 共享生命周期，自身零本地依赖）+ 本地能力组合 `src/main/bootstrap.ts`，产物含 `out/main/local-service-child.js`。正式版远端日常业务后端默认开关保持不变。
  - 纯远端入口（`pnpm run build:remote-only`，`--mode remote-only`）：`src/main/entries/remote-only-main.ts` → `bootstrapRemoteComposition`（`src/main/remote-only/composition.ts`）。入口静态依赖闭包**不含** `packages/local-service`、`local-process`、`bootstrap.ts`、本地迁移协调器，也不导入 `utilityProcess`。远端货品会话后端在此变体默认启用以连接真实 `ims-service`；本地迁移 IPC 只返回明确不可用结果（不导入协调器）。构建期 `pure-remote-static-import-guard` 若发现任何模块引用本地服务包/子进程/本地组合会直接中止构建；不生成 `local-service-child`。
  - 双源验证入口（`pnpm run build:dual-source`，`--mode dual-source`）：`src/main/entries/dual-source-main.ts`，显式同时启用本地子进程后端与远端会话业务后端（供同 ID 来源隔离与故障不回落验证，不改变正式标准入口开关）。
  - 无源验证入口（`pnpm run build:no-source`，`--mode no-source`）：`src/main/entries/no-source-main.ts` → `bootstrapRemoteComposition({ variant: 'no-source', defaultSource: null, enableRemoteDataBackend: false })`。启动 `active: null`、`availableSources` 全 false，UI 显示“尚未配置可用的数据源”，远端配置与全局设置仍可用。
- **纯远端类型检查**：`tsconfig.remote-only.json`（命令 `pnpm run typecheck:remote-only`）只编译纯远端入口与契约/UI 源文件，`include` 不含 `packages/local-service`，`exclude` 排除本地子进程与本地组合；`tsc --listFiles` 实测列表零 `local-service`/`local-process` 路径。根 `tsconfig.json` 的 `include` 也已移除对 `packages/local-service` 目录的硬编码。
- **IPC 错误边界（不再在契约或 UI 中解析 IPC 文案）**：所有 Preload 调用统一经 `invokeBridge`（`src/preload/index.ts`），拒绝原因在 `src/preload/invoke-error.ts` 的 `normalizeInvokeError` 中一次性剥离 Electron `Error invoking remote method '...':` 包装、提取结构化 `code` 字段并生成干净 `Error`。`@ims/contracts` 已删除 `stripIpcErrorPrefix` 和消息子串猜测错误码逻辑（`toContractError` 只读取结构化 `code`/`message` 与 fallback，`outcomeKnown` 语义不变）；`apps/ui` 的 `extractSwitchErrorMessage` 不再调用任何 IPC 前缀剥离函数。
- **无隐式本地默认值**：`createAppMetadataDataSourcePersistence(database)` 强制要求显式传入 `DatabaseSync`，不再缺省回退到 `getDatabase()`；宿主图片协议未显式注入本地图片读取器时 `local` 一律 404；纯远端与无源装配不注册本地后端和本地迁移。
- **物理缺包与真实远端证据**：
  - `pnpm run test:pure-remote:package`：临时目录复制纯源码（物理不含 `packages/local-service`、`src/main/local-process/`、`bootstrap.ts`、`node_modules`、旧 `out`、锁文件），改写依赖清单移除 `@ims/local-service` 并用全新隔离 `--store-dir` 冷安装；在变体清单下跑 `typecheck`、`build:ui`（独立 UI 产物）、`build:remote-only` 与 `build:no-source`、边界检查，再分别 `electron-builder --dir` 打出纯远端和无源目录包并用 `@electron/asar` 断言 ASAR 内无子进程入口、无 `local-service` 文件、`package.json` 无本地包依赖、主包无本地业务实现标记。
  - `pnpm run test:pure-remote:e2e`（可 `--package-result <result.json>` 复用已打好的包）：启动真实 Docker Postgres + Rust `ims-service`（临时随机数据库与随机账号），通过 CDP 驱动打包的纯远端/无源 `.app` 以及双源/纯远端组合完成全部真实远端验收（见 `TASK-09-LOG.md`）。
  - CI：新增 `.github/workflows/variant-isolation.yml`，跑边界检查、`typecheck:remote-only`、单元测试与物理排除本地包冷安装构建/打包检查。

## 最终依赖图与公共测试装配（Task 10）

```text
@ims/contracts（纯 DTO / 转换 / 客户端接口 / 纯常量，零 Node/Electron）
   ├── @ims/ui（React UI，useAdapter 注入，禁止 window.*Api） ← src/renderer（桌面薄壳 desktop-adapter）← Preload Bridge
   ├── @ims/mock-service（纯内存 Mock，仅测试与浏览器独立入口）
   ├── @ims/local-service（纯 Node 本地服务：业务库、事务、Excel 解析、图片、撤销、RPC 协议与服务端；仅依赖 contracts 与纯 Node 库）
   └── src/main（宿主壳）
        ├── desktop-runner.ts（共享窗口/退出生命周期，零本地依赖）← 四个入口分别装配：
        │    ├── index.ts → bootstrap.ts（本地子进程 RPC + 远端配置/迁移）—— 标准与双源验证入口共用 bootstrap 装配
        │    ├── entries/remote-only-main.ts → remote-only/composition.ts（零本地依赖）—— 纯远端入口
        │    └── entries/no-source-main.ts → remote-only/composition.ts（零本地依赖）—— 无源入口
        ├── local-process/（utilityProcess.fork、纯传输接口 RPC 客户端、RPC 适配器）—— 仅被 bootstrap.ts 与本地子进程入口引用
        └── image-protocol.ts / goods.ts / goods-transfer.ts / migration/service.ts（纯宿主通道与协调器，不直连业务 SQL）
```

- 依赖方向自动门禁：`pnpm run test:boundaries` 执行 `scripts/check-boundaries.mjs`（全边界区域扫描）与 `tests/boundaries.test.mjs`（14 项正反例与四入口 AST 运行时依赖闭包断言）。CI 质量门禁已把 `test:boundaries` 加到 `build-release.yml` 的 test job，并由独立的 `variant-isolation.yml` 工作流检查物理排除本地包后的隔离安装构建。
- 公共测试工厂：`tests/helpers/test-server.mjs`（`createTestViteServer`）统一测试用 Vite SSR 服务器配置；`tests/helpers/local-test-assembly.mjs`（`createLocalTestAssembly`）集中通过真实模块注册本地测试 Handler；业务单测保留，另以 `pnpm run test:production-smoke` 直接启动四个变体的真实生产入口 `out/main/index.js` 验证零漏注册与真实生命周期。
