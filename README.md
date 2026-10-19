# IMS Local

## Planned Features

- Record product information
- Import and export Excel
- Export PDF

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
pnpm run build
pnpm run start
```

`build` 会先执行类型检查，再构建主进程、预加载脚本和渲染进程。`start` 使用生产构建启动应用。

应用仅允许一个实例运行。再次启动时，次要进程会退出，主实例会恢复并聚焦已有窗口；渲染页面加载失败时，应用会销毁不可用窗口并以失败状态退出。

## SQLite

应用启动时会在 `app.getPath('userData')/ims-local.db` 创建数据库，启用外键和 WAL，并执行尚未应用的迁移。

macOS 默认路径为：

```text
~/Library/Application Support/IMS Local/ims-local.db
```

当前包含以下业务表：

- `products`：商品名称、货号（唯一）、主图文件名
- `product_skus`：SKU 编码（全局唯一）、颜色名称、色值（`#RRGGBB`），随商品级联删除

数据库初始化失败会阻止应用启动。

商品主图保存在 `app.getPath('userData')/product-images/`，文件名由应用生成，界面通过自定义 `ims-image://` 协议读取；替换或移除主图、删除商品时会删除旧图片文件。

迁移注册版本必须为正整数、唯一且严格递增。若数据库已应用的版本高于当前应用内置的最高迁移版本，应用会在执行迁移或写入元数据前拒绝启动。

## 打包

```bash
pnpm run dist:mac
pnpm run dist:win
pnpm run dist:linux
```

- macOS：DMG、ZIP
- Windows：NSIS
- Linux：AppImage

安装包输出到 `release/`。应在目标平台或配置好的 CI 环境构建对应安装包；当前初始化只在 macOS 上验证 DMG 和 ZIP。

本次不包含代码签名和 Apple 公证。未签名、未公证的 macOS 应用可能受到 Gatekeeper 限制，正式分发前需要配置签名与公证。
