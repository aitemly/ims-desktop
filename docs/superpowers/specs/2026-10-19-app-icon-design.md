# IMS Local 应用图标设计

日期：2026-10-19

## 目标与范围

将用户提供的 `ico.png` 作为 IMS Local 的应用图标，并把图标资源放入 electron-builder 约定的资源目录。图标用于打包后的应用、安装器和跨平台安装包配置。

本次交付包含：

- 将根目录的 `ico.png` 移动到 `build/icon.png`。
- 从该 PNG 生成 macOS 使用的 `build/icon.icns`。
- 从该 PNG 生成 Windows 使用的 `build/icon.ico`。
- 将 `build/icon.png` 用作 Linux 图标及后续图标源。
- 在 `electron-builder.yml` 中分别配置三个平台的图标。
- 重新构建并验证 macOS DMG 和 ZIP。

本次不包含运行时代码修改、React 页面图标展示、BrowserWindow 图标路径、签名、公证、自动更新，以及 Windows/Linux 安装包的实际构建验证。

## 资源与组件边界

`build/` 是 electron-builder 的约定资源目录，专门存放打包资源。`build/icon.png` 是唯一的 PNG 图标源和 Linux 图标；`build/icon.icns` 与 `build/icon.ico` 是从它生成的平台专用资源。三份图标都纳入 Git，使后续在任一平台打包时不依赖当前 Mac 的图标生成工具。

`electron-builder.yml` 只负责声明平台与图标文件的映射。应用源码不读取这些文件，保持打包资源和运行时代码的边界。

## 生成方式

macOS 图标使用系统自带的 `sips` 和 `iconutil` 生成，覆盖标准 iconset 尺寸。Windows 图标使用本机 `ffmpeg` 从同一 PNG 生成 256×256 ICO。Linux 直接使用 `build/icon.png`。

生成后检查 PNG、ICNS、ICO 的格式和尺寸，并从 ICNS 导出临时预览图确认内容没有损坏。临时预览文件不提交。

## electron-builder 配置

macOS 配置 `icon: build/icon.icns`，Windows 配置 `icon: build/icon.ico`，Linux 配置 `icon: build/icon.png`。现有 appId、productName、输出目录、安装包目标和 NSIS 设置保持不变。

## 验证与验收

按以下顺序验收：

1. `build/icon.png`、`build/icon.icns`、`build/icon.ico` 均存在且格式、尺寸符合目标平台要求。
2. 临时 ICNS 预览图显示 IMS 图标内容完整，随后删除预览文件。
3. `npm run typecheck` 和 `npm run build` 通过。
4. `npm run dist:mac` 重新生成 DMG 和 ZIP。
5. 打包后的 `.app` 资源目录包含 `icon.icns`，DMG 和 ZIP 完整性校验通过。
6. Windows/Linux 只检查 electron-builder 图标配置和生成资源，不在当前 macOS 环境声称其安装包已验证。
