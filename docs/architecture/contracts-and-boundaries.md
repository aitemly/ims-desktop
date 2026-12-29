# 契约与依赖边界

> 状态：前后端分离 Task 02（2026-12-29）落地。`src/shared/*` 仅保留短期兼容转发，计划在 Task 09 清理。

## 包与调用关系

仓库根目录通过 `pnpm-workspace.yaml` 纳入 `packages/*`。根目录 `package.json` 继续持有应用版本、发布脚本与 Electron 打包入口。

- `packages/contracts`（`@ims/contracts`）：
  - 纯类型、纯常量与纯函数，包含业务模型（`Goods` 等 UI DTO 与 `GoodsRecord`/`ColorRecord` 存储行类型分离）、`ApiResult`/远端/迁移/导入导出等结果类型、结构化 `ContractError`/`ContractResult`、能力声明 `ServiceCapabilities`、事件名 `AdapterEventMap` 与订阅管理 `createSubscriptionGroup`。
  - 客户端接口：业务侧 `GoodsClient`/`GoodsTransferClient`/`DataSourceClient`/`MigrationClient` 组成 `BusinessClients`；平台侧 `AuthClient`/`SettingsClient`/`RemoteClient`/`UpdateClient`/`RuntimeClient` 组成 `PlatformClients`；根对象 `AdapterClient` 供后续 UI Provider 注入。
  - 错误/结果转换：`stripIpcErrorPrefix`、`toContractError`、`fromApiResult`、`fromRemoteResult`、`fromTransferResult`、`fromGoodsMutationResult`、`fromGoodsUndoResult`、`fromMigrationResult`、`toApiFailure`、`runAsContractResult`。统一产出 `{ code, message, outcomeKnown }`，使 UI 逐步不再依赖 IPC 前缀和中文提示子串；写入结果未知（`OUTCOME_UNKNOWN`）恒为 `outcomeKnown: false`。
  - 不依赖 Electron、Node 内置模块、React 或 `window` 全局；`tsconfig.json` 固定 `"lib": ["ES2022", "DOM"]`、`"types": []`、`"typeRoots": []` 隔离环境全局类型。

## 桌面通信层（不属于业务契约）

- `src/main/ipc/channels.ts`：全部 8 组 `*_CHANNELS` 常量（42 个 invoke 通道名 + 7 个推送通道名的常量表），纯字符串常量，供 Main 与 Preload 使用。
- `src/preload/bridge-types.ts`：将窗口 `*Bridge` 类型直接定义为对应 `*Client` 的类型别名；`src/preload/index.ts` 仍按原有顺序暴露 9 个 `window` key，行为不变。
- `src/shared/*.ts`：短期转发入口，从 `@ims/contracts`、`src/main/ipc/channels.ts` 和 `src/preload/bridge-types.ts` 重导出原有名称；`color-names.ts` 是纯工具函数（依赖浏览器/Node 通用的 `@lostelk/nearest-color`），原样保留。

构建时 `electron.vite.config.ts` 的 `externalizeDepsPlugin({ exclude: ['@ims/contracts'] })` 会把契约代码打包进 `out/main` 与 `out/preload`，打包应用不依赖外部 `@ims/contracts` 运行目录。

## 依赖方向检查

命令（在 `repos/ims-desktop`）：

```bash
pnpm run typecheck         # 根 tsc + packages/contracts/tsconfig.json（无 Node 全局类型）隔离编译
pnpm run test:boundaries   # 边界检查 CLI + 正反例自检测试
pnpm run build:contracts   # tsc -p packages/contracts/tsconfig.build.json（.ts 导入重写为 .js，输出 packages/contracts/dist）
```

边界规则（实现于 `scripts/lib/boundary-check.mjs`，基于 `@babel/parser` AST，区分类型引用与运行时依赖）：

| 区域 | 禁止内容 |
| --- | --- |
| `packages/contracts/**` | `electron`/`electron-updater`、Node 内置模块（`node:*` 与内置名）、`React`、后台/适配器包、越界导入包外源码、非字面量动态导入、`/// <reference>` 到 Node/外部路径、`process`/`Buffer`/`window` 等全局标识符与 Node 类型引用 |
| `src/shared/**`（兼容转发层） | Electron、Node 内置模块、除纯常量 `src/main/ipc/channels` 以外的主进程实现导入 |
| `src/renderer/**`（过渡 UI） | `electron` 与 Node 内置模块的类型/运行时导入；不得新增引用 `window.*Api`/`window.runtime` 的文件，且只允许减少（基线固定为 16 个文件、59 处引用） |
| `apps/ui/**`、`packages/ui/**`（未来独立 UI 包） | 在 `src/renderer` 规则基础上严格禁止任何 `window.*Api`/`window.runtime` 访问（必须注入客户端） |
| `packages/local-service/**`（Task 06 落地后自动生效） | `electron`、`react`/`react-dom`、`src/main/**` 主进程实现、`adapter-remote` 实现、`window` 全局；允许 `node:*` 内置模块 |
| `packages/adapter-remote/**` | `node:sqlite`、直连 `local-service` |

## 基线夹具与性能基准复现

- 隔离夹具：`node scripts/build-baseline-fixtures.mjs`（默认在系统临时目录构建并在完成后清理；`--keep` 或 `--out <dir>` 保留）；自动化校验在 `tests/baseline-fixtures.test.mjs` 随 `pnpm test` 运行。
- 性能基准：`pnpm run bench:baseline`（自动先执行生产构建，再用真实 Electron 在临时 `userData` 上测量窗口可交互时间、IPC 列表加载、带图导入/导出和进程树峰值内存；`IMS_BENCH_OUT` 指定 JSON 输出路径）。
