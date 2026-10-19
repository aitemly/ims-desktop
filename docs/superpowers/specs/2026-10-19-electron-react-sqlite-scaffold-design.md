# IMS Local Electron + React + SQLite 初始化设计

日期：2026-10-19

## 目标与范围

在当前空仓库中初始化一个可开发、可构建、可打包的桌面应用骨架，技术栈为 Electron、React、TypeScript、electron-vite 和 electron-builder。应用同时提供 SQLite 数据库基础设施，使用 Electron 内置 Node.js 的 `node:sqlite` 模块。

本次交付包含：

- Electron 主进程、预加载脚本和 React 渲染进程的基础结构。
- 一个 IMS Local 欢迎页，显示 Electron、Chrome 和 Node.js 版本。
- SQLite 数据库文件管理、启动初始化、迁移机制和内部元数据读写。
- Windows、macOS、Linux 的 electron-builder 打包配置。
- 在当前 macOS 环境实际验证开发运行、生产构建、数据库初始化和安装包生成。

本次不包含商品信息、Excel 导入导出、PDF 导出、业务数据库表、业务 IPC、数据库管理界面、签名、公证、自动更新和自定义图标。

## 技术选择

使用 electron-vite 统一管理主进程、预加载脚本和渲染进程的开发与构建，避免手动维护多组 Vite 配置。使用 npm 管理依赖并生成锁文件，Node.js 版本为 24 LTS，通过 `.nvmrc` 声明主版本。

SQLite 使用 `node:sqlite`，不引入第三方原生模块，从而避免针对 Electron 重建原生依赖。数据库同步 API 仅在主进程使用；初始化发生在应用启动阶段，不在 React 渲染期间执行。

## 目录与组件边界

工程按以下职责组织：

- `src/main`：Electron 应用生命周期、窗口创建、生产/开发页面加载，以及数据库初始化与关闭。
- `src/main/database.ts`：数据库连接、文件路径、PRAGMA 配置、迁移执行和内部元数据读写。
- `src/main/migrations`：按版本排序的迁移定义；初始迁移只创建应用内部元数据表。
- `src/preload`：通过 `contextBridge` 暴露只读运行时版本信息。
- `src/renderer`：React 入口、欢迎页和样式。
- `electron.vite.config.ts`：三个进程入口的构建配置。
- `electron-builder.yml`：应用元数据、构建输入和跨平台安装包目标。

主进程与数据库模块分离：窗口生命周期代码不直接拼写 SQL，数据库模块不创建窗口或依赖 React。预加载脚本不暴露数据库连接、SQL 执行能力或通用 IPC。

## 窗口与安全

主进程在应用命名后、任何启动或数据库初始化之前获取单实例锁。未获得锁的次要进程直接退出，不打开数据库；主实例收到 `second-instance` 事件后恢复、显示并聚焦已有窗口，没有窗口时创建新窗口。

主进程在数据库初始化成功后创建浏览器窗口。开发模式加载 electron-vite 提供的开发服务器地址，生产模式加载构建后的本地 HTML。实现标准的 macOS `activate` 行为，并在非 macOS 平台的全部窗口关闭后退出应用。

窗口启用 `contextIsolation`，关闭 `nodeIntegration`。React 页面只接收预加载脚本暴露的 Electron、Chrome 和 Node.js 版本，不获得 Node.js 或文件系统访问能力。

## SQLite 数据流与迁移

数据库文件位于 `app.getPath('userData')/ims-local.db`。初始化时先确保父目录存在，再打开数据库并启用外键约束和 WAL 日志模式。

迁移执行器首先校验注册版本为正整数、唯一且严格递增。执行器创建或读取 `schema_migrations` 表后，若最高已应用版本高于当前构建内置的最高迁移版本，会在执行任何迁移或元数据写入前拒绝启动。否则按版本顺序执行尚未应用的迁移，并在同一事务中记录迁移版本。初始迁移创建 `app_metadata` 内部键值表，用于应用元数据，不承载商品等业务数据。

每次启动在迁移完成后写入 `last_opened_at` 元数据并读回，同时读取当前迁移版本，以验证数据库可写、可读。该信息只用于主进程诊断，不暴露到渲染进程。应用退出前关闭数据库连接。

本次没有渲染进程到数据库的业务数据流。后续业务功能应通过主进程中的专用服务和窄范围 IPC 接口访问数据库，而不是向页面开放 SQL。

## 错误处理

数据库目录创建、连接、迁移或读写自检失败时，主进程记录具体错误并以失败状态终止启动，不创建继续运行的空壳窗口。迁移执行失败时回滚当前事务。

类型检查是生产构建和打包的前置步骤，任一失败都会阻止后续产物生成。窗口加载失败时记录错误、销毁不可用窗口并以失败状态退出。初始启动、`activate` 和 `second-instance` 的窗口创建共用这一处理，并显式捕获加载 Promise，避免未处理的 Promise rejection。

## 构建与打包

提供以下 npm 脚本：

- `dev`：启动带热更新的 Electron 开发环境。
- `typecheck`：执行 TypeScript 类型检查。
- `build`：先类型检查，再构建主进程、预加载脚本和渲染进程。
- `start`：加载生产构建并启动 Electron。
- `dist:mac`：完成生产构建并生成 macOS 安装产物。
- `dist:win`：完成生产构建并生成 Windows 安装产物。
- `dist:linux`：完成生产构建并生成 Linux 安装产物。

electron-builder 使用产品名 `IMS Local` 和应用标识 `com.ims.local`。macOS 目标为 DMG 和 ZIP，Windows 目标为 NSIS，Linux 目标为 AppImage。构建输出目录与安装包输出目录加入 `.gitignore`。

README 将商品记录、Excel 导入导出和 PDF 导出标为 `Planned Features`，并补充环境要求、开发命令、单实例与数据库行为、打包命令，以及未签名、未公证安装包的限制。

## 验证与验收

按以下顺序验收交付物：

1. npm 依赖安装成功，锁文件生成。
2. `npm run typecheck` 通过。
3. `npm run build` 通过。
4. `npm run dev` 实际启动 Electron，欢迎页和版本信息正常显示，数据库文件、迁移记录和 `last_opened_at` 元数据写入并可读回。
5. `npm run start` 实际启动生产构建，页面与数据库初始化正常。
6. `npm run dist:mac` 在当前 Mac 生成 DMG 和 ZIP 产物。

Windows 和 Linux 仅检查打包配置及脚本，不在当前 macOS 环境声称其安装产物已经运行验证。项目当前没有测试体系，本次不新增单元测试框架；以上真实启动、数据库检查和构建命令作为本次骨架的验证手段。
