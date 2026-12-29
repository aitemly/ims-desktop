# @ims/local-service

独立的 Node.js 本地服务包（前后端分离 Task 06 抽取）：

- 拥有本地 SQLite 业务库（`ims-local.db`）连接、001–014 历史迁移、图片文件存储（`goods-images` 与旧 `product-images` 兼容迁移、回收站）、货品/颜色/库存/箱规事务、批量导入计划与写入、实例内撤销历史（上限 100，实例间隔离）及历史 scrypt 密码函数（供迁移 012 兼容）。
- **纯 Node**：只依赖 `node:*` 内置模块和 `@ims/contracts`，不导入 Electron、React、桌面主进程或远端实现，不监听任何 HTTP 端口。
- **历史认证数据不作为应用锁**：业务库里的 `auth_user`/`app_settings` 表只按历史迁移规则保留兼容结构；应用锁由宿主应用配置库 `ims-app.db` 管理。

## 编程接口

```ts
import { createLocalService } from '@ims/local-service'

const service = createLocalService({ dataDir: '/path/to/data-dir' })
// 构造函数不读写文件；首次 initialize() 才创建/打开数据库、执行迁移、迁移旧图片目录并清理回收区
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
| `initialize()` | 幂等：未打开则打开并迁移至 schema v14、迁移旧图片目录（仅当旧目录存在）、清空回收区；已 `ready` 时重复调用返回相同信息且不重置撤销栈；失败回滚并关闭临时句柄 |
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
