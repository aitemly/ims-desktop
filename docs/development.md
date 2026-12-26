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
pnpm run build
pnpm run start
```

`build` 会先执行类型检查，再构建主进程、预加载脚本和渲染进程。`start` 使用生产构建启动应用。

`test:ui` 构建后使用 Electron 隔离窗口验证分页、滚动加载、拖动多选、当前页全选、右键批量删除与撤销、不同窗口尺寸、字段选择、导出预览、取消保存、Excel/PDF 文件生成及导入校验和确认。测试使用临时数据库，截图、生成文件和结果保存在命令输出的临时目录中。

`test:contract` 是显式的跨仓库集成测试：需要 Rust 工具链和项目 Compose 的 `ims-infra-postgres`（`127.0.0.1:55432`），会临时构建 `ims-service`、创建独立测试数据库和临时账号并启动服务，验证 `RemoteGoodsDataAccess`、图片上传读取、`RemoteImageResolver` 鉴权图片下载和乐观锁冲突。结束后会停止进程并删除临时数据库与目录。常规 `pnpm test` 不启动外部服务，只运行本地/远端共享契约和适配器单元测试。

应用仅允许一个实例运行。再次启动时，次要进程会退出，主实例会恢复并聚焦已有窗口；渲染页面加载失败时，应用会销毁不可用窗口并以失败状态退出。
