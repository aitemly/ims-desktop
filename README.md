# 货品管理

应用、安装包、窗口和“关于”信息显示为“货品管理”。内部包名 `ims-local`、应用标识 `com.ims.local` 保持不变；用户数据和会话目录继续使用 `appData/IMS Local`，数据库及图片无需迁移。

## Planned Features

- Record goods information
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
pnpm test
pnpm run test:ui
pnpm run build
pnpm run start
```

`build` 会先执行类型检查，再构建主进程、预加载脚本和渲染进程。`start` 使用生产构建启动应用。

`test:ui` 构建后使用 Electron 隔离窗口验证分页、滚动加载和不同窗口尺寸。测试使用临时数据库，截图和结果保存在命令输出的临时目录中。

应用仅允许一个实例运行。再次启动时，次要进程会退出，主实例会恢复并聚焦已有窗口；渲染页面加载失败时，应用会销毁不可用窗口并以失败状态退出。

## SQLite

应用启动时会在 `app.getPath('userData')/ims-local.db` 创建数据库，启用外键和 WAL，并执行尚未应用的迁移。

macOS 默认路径为：

```text
~/Library/Application Support/IMS Local/ims-local.db
```

当前包含以下业务表：

- `goods`：货号（货品主字段，必填且唯一）、货品名称、主图文件名、默认单价、体积、重量
- `goods_colors`：颜色编码（全局唯一）、颜色名称、色值（`#RRGGBB`）、缩略图文件名、库存、单价、体积、重量，随货品级联删除

新增颜色时会填入货品当前的默认单价、体积、重量，库存默认为 0；颜色属性可独立修改，之后修改货品默认属性不会覆盖已有颜色。货品库存为全部颜色库存之和，由系统计算，不单独存储或编辑。

单价单位为元，最多两位小数，在 SQLite 中以整数分保存；体积单位为 m³，重量单位为 kg，最多六位小数。库存必须为非负整数，其余数值也不能为负数。升级至迁移版本 3 时，已有货品与颜色的新增字段均初始化为 0，原有信息和图片保持不变。

`pnpm test` 使用临时数据库验证迁移、货品与颜色属性保存、默认值填充、库存汇总、数值校验和组件渲染，不使用应用的实际数据库。

数据库初始化失败会阻止应用启动。

货品主图保存在 `app.getPath('userData')/goods-images/`，文件名由应用生成，界面通过自定义 `ims-image://` 协议读取；替换或移除主图、删除货品时会删除旧图片文件。

每种颜色可上传缩略图作为颜色值，支持 PNG、JPG、WebP、GIF，单张不超过 10 MB；列表和卡片优先显示图片色样，无图片或图片加载失败时显示备用色值。颜色缩略图与货品主图存放于同一图片目录。替换、移除缩略图，删除颜色或货品时会清理对应文件；取消编辑不写入图片，保存失败会回收新上传文件并保留原图片。

迁移版本 6 为 `goods_colors` 新增 `image_file` 字段，旧记录默认无缩略图，继续使用原有色值；颜色接口返回 `imageUrl`，编辑原有颜色时携带其 `id`，通过 `image` 指定保留、替换或移除。无 `id` 的颜色作为新记录保存。

迁移版本 4 将旧业务表原地更名为 `goods`、`goods_skus`，关联字段改为 `goods_id`。迁移版本 5 再将明细表原地更名为 `goods_colors`，同步更新关联索引，保留记录、编码唯一约束、库存、排序和外键关系。原有图片目录自动迁移至 `goods-images/`；若新旧目录同时存在，旧图片仍可读取。历史迁移中的旧名称保留，仅用于兼容升级。当前代码、接口、组件和样式统一使用 `Goods / goods`、`Color / color` 命名，货品及保存参数通过 `colors` 字段传递颜色明细。渲染进程通过 `window.goodsApi` 调用 `goods:*` 通道，保存结果使用 `goods` 字段。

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
