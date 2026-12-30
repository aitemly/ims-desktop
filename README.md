# 货品管理

本地货品、颜色与库存管理桌面应用：桌面端使用 Electron + React + TypeScript，本地业务由独立 Utility Process 子进程内的 `@ims/local-service` 与 SQLite（内置 `node:sqlite`）提供，UI 只通过注入的 Adapter 客户端访问业务；支持批量导入导出、图片管理，并可连接自建的 `ims-service` 远端服务（支持首次向远端迁移及日常远端业务切换（含撤销、Excel 导入和一致性快照导出））。

桌面端使用 `appData/IMS Desktop` 存放用户数据。当前开发版首次启动会创建新的配置库，首次使用本地货品时创建新的业务库。原 `IMS Local` 目录保持原样，旧货品、图片、登录设置和远端会话均不会自动导入。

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
