# 货品管理

本地货品、颜色与库存管理桌面应用：桌面端使用 Electron + React + TypeScript，本地业务由独立 Utility Process 子进程内的 `@ims/local-service` 与 SQLite（内置 `node:sqlite`）提供，UI 只通过注入的 Adapter 客户端访问业务；支持批量导入导出、图片管理，并可连接自建的 `ims-service` 远端服务（支持首次向远端迁移；日常远端业务切换开放范围由正式开关控制）。

应用、安装包、窗口和“关于”信息显示为“货品管理”。仓库与内部包名为 `ims-desktop`，安装包文件名前缀为 `ims-desktop`；应用标识 `com.ims.local` 保持不变，用户数据和会话目录继续使用 `appData/IMS Local`，数据库文件仍为 `ims-local.db`，数据库及图片无需迁移。

## 文档

- [安装与开发](docs/development.md)
- [打包](docs/packaging.md)
- [版本号规则与 CI 发布](docs/release.md)
- 功能说明
  - [全局设置与登录](docs/features/auth-and-settings.md)
  - [批量导入与导出](docs/features/import-export.md)
  - [列表批量操作](docs/features/batch-operations.md)
- 架构说明
  - [SQLite 数据库](docs/architecture/database.md)
  - [数据源切换](docs/architecture/data-source.md)
  - [契约与依赖边界](docs/architecture/contracts-and-boundaries.md)
