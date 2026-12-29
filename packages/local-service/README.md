# @ims/local-service

独立的 Node.js 本地服务包。

- 管理 `ims-local.db`、`goods-images`、图片回收站、货品和库存事务、批量导入及首次迁移快照。每个实例按工作区隔离撤销记录，最多保留 100 条。
- **纯 Node**：只依赖 `node:*` 内置模块、`@ims/contracts` 和纯 Node 库 `exceljs`（Excel 解析）与 `@lostelk/nearest-color`（自动色名匹配），不导入 Electron、React、桌面主进程或远端实现，不监听任何 HTTP 端口。
- 应用锁、偏好和数据源选择由宿主管理，业务库不保存认证凭据。

## 编程接口

```ts
import { createLocalService } from '@ims/local-service'

const service = createLocalService({ dataDir: '/path/to/data-dir' })
// 首次 initialize() 才打开或创建业务库并清理图片回收区。
service.initialize()
service.ready()

const ctx = { source: 'local', generation: 0, undoContextId: 'example' }
const created = await service.goods.create(ctx, {
  articleNumber: 'A-001', name: '示例货品', unitPrice: 19.9,
  cartonSize: '20*10*5', volume: 0.001, capacity: 10, weight: 0.2,
  image: { kind: 'keep' },
  colors: [{ code: 'A-001-R', colorName: '红', colorHex: '#FF0000', stock: 5, unitPrice: 19.9, weight: 0.2 }]
})

service.close() // 幂等关闭连接并清空实例内撤销栈；再次 initialize() 从磁盘重开
```

生命周期约定：

| 方法 / 属性 | 行为 |
| --- | --- |
| `createLocalService({ dataDir })` / `new LocalService(...)` | 纯内存构造，不创建目录或文件；缺少 `dataDir` 直接抛错 |
| `initialize()` | 打开业务库，空库直接创建当前表结构并设置 user_version = 1。重复调用保留撤销栈，失败时关闭临时句柄。 |
| `ready()` | 若当前未打开/未就绪抛 `Local service is not ready...`，否则返回实例本身（可链式调用） |
| `database` / `goods` | `database` 在未就绪时抛错；`goods` 为 `GoodsDataAccess` 接口实现，方法在未初始化时抛错 |
| `close()` | 幂等关闭数据库连接、将状态置为 `'closed'` 并清空撤销栈；已关闭时重复调用安全 |

## 独立命令行入口

无需构建即可用 Node 24 直接运行 TypeScript 源码入口（内部相对导入均使用 `.ts` 扩展）：

```bash
node packages/local-service/src/cli.ts verify --data-dir /tmp/ims-ls-demo
node packages/local-service/src/cli.ts init --data-dir /tmp/ims-ls-demo
node packages/local-service/src/cli.ts seed --count 30 --data-dir /tmp/ims-ls-demo
node packages/local-service/src/cli.ts stats --data-dir /tmp/ims-ls-demo
```

也可先 `tsc -p tsconfig.build.json`（`rewriteRelativeImportExtensions` 将 `.ts` 重写为 `.js`）后运行 `node dist/cli.js ...`（包内 `bin` 已映射 `ims-local-service`）。所有子命令必须显式指定 `--data-dir` 防止误写用户目录，并在完成后关闭服务退出。

## 验证命令

- 包测试（原生 Node）：`pnpm --filter @ims/local-service test`（或仓库根 `pnpm run test:local-service`）
- 类型检查与构建：`tsc --noEmit -p tsconfig.json`、`tsc -p tsconfig.build.json`
- 隔离安装与运行验证（在仓库根执行）：`pnpm run test:local-service:isolated`

## 受限业务接口（Task 07：图片、导入与首次迁移）

本地服务通过实例方法暴露受限能力（除文档特别说明的同进程解码器工厂外，参数与返回值均为可 `structuredClone` 的纯数据，不暴露数据库句柄、窗口对象或文件路径）：

- 图片读取方法 `readImageData({ fileName })` 和 `readImageByUrlData({ imageUrl })` 只访问 `goods-images`，校验文件名、扩展名和 10 MiB 上限，返回字节与 MIME 或 null。
- Excel 导入：`previewImportExcel(bytes, { inspectorFactory }?)` 与 `createImportTransfer({ inspectorFactory })` 负责 ZIP 归档限制（20 MB 文件 / 128 MB 解压 / 结构限制）、浮动图片位置/格式/大小校验、行解析、业务校验、导入计划与确认前基线复核及事务写入。图片解码取色通过显式接口注入（桌面注入 Chromium 检查器，纯 Node 测试可注入任意替身）；**未提供解码器时，含有效图片的预览显式抛 `IMPORT_IMAGE_DECODER_UNAVAILABLE`**，不含图片的预览正常完成。单格图片解码错误记入 `preview.issues` 并在 `finally` 关闭检查器。
- 导入预览最多同时保留 4 份，有效期 15 分钟。确认只接收 `previewHandle`，消费一次后失效。确认失败或服务重启后需要重新预览。
- 进程外纯数据导入接口：导出 `inspectImportWorkbookPictures(bytes)`（返回 `{ key, extension, data }[]` 与放置问题）与 `buildImportPreview({ buffer, current, inspections })`（应用外部传入的检查结果，纯数据调用零函数入参）。进程外调用方先扫描、再在拥有解码能力的一侧生成 `inspections`、最后回传生成预览。
- 首次迁移通过 `service.migration` 提供的异步 `LocalMigrationStagingPort` 访问。
  - `captureMigrationSnapshot(sourceInstanceId)` 在实例写互斥队列内完成一次性一致业务数据捕获和图片暂存（与本地导入及其他本地写入串行，不与正在异步暂存图片的单条写入交错），返回 `{ snapshotId, manifest }`；后续分片上传只通过 `readMigrationStagedFile`（带文件名白名单、SHA-256 与大小核验）读取暂存文件，不占用业务写锁。
  - `getMigrationStats` / `getSourceInstanceId` / `loadMigrationPointer` / `saveMigrationPointer` / `loadMigrationManifest` / `hasMigrationSnapshotFiles` / `readMigrationProgress` / `writeMigrationProgress` / `discardMigrationSnapshot` 封装全部业务库元数据 SQL 与暂存目录读写（来源实例 ID 与迁移指针沿用 `app_metadata` 中 `migration_source_instance_id` / `first_migration_pointer` 键）。`snapshotId` 强制白名单 UUID 校验，内部暂存根目录为 `<dataDir>/migration-staging`，绝不接受外部传入路径。

## RPC 协议与服务端模块（Task 08）

包内新增两个纯 Node 模块（子路径导出 `./rpc-protocol` 与 `./rpc-server`），不包含任何 Electron 依赖：

- `@ims/local-service/rpc-protocol`：协议版本常量、`LOCAL_RPC_OPERATIONS` 白名单与每操作超时/大小上限、`encodeRpcPayload`（大于 1 MiB 用 `node:v8` 序列化切为 2 MiB 字节块）和 `RpcPayloadAssembler` 重组器。跨进程载荷只传结构化数据，不支持传函数、`AbortSignal`、SQL 或任意路径执行指令。
- `@ims/local-service/rpc-server`：`createLocalRpcServer(options)` 在子进程内驱动一个 `LocalService` 实例，通过注入的 `postMessage` 收发消息。支持握手 `hello`/`init`/`init-ack`、按 `requestId` 的 `cancel`（仅作用于读）、`import.*` 预览句柄缓存、`image.read`、`migration.*` 端口、`control.health`/`control.status`/`control.closeDatabase` 以及优雅 `shutdown`（排空写、关库、ACK 后退出）和 `handleParentDisconnect()` 自清理。
