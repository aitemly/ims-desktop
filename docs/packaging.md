# 打包

```bash
pnpm run dist:mac
pnpm run dist:win
pnpm run dist:linux

# 纯本地（不发布）安装包与子进程验证脚本
pnpm run test:local-service:asar      # 构建并启动标准包验证本地子进程、崩溃重启与退出
pnpm run test:release-artifacts       # 本地构建 arm64/x64/win 包并核对更新清单与架构（--publish never）
```

- macOS：DMG、ZIP
- Windows：NSIS
- Linux：AppImage

安装包输出到 `release/`。`electron-builder.yml` 的 `files` 为 `out/**`，因此 `app.asar` 同时包含主入口 `out/main/index.js`、本地服务 Utility Process 子进程入口 `out/main/local-service-child.js`、共享 `out/main/chunks/` 与运行期依赖（项目不使用原生 npm 模块，SQLite 使用 Electron 内置 `node:sqlite`）。本地正式发版应在目标平台或已配置 CI 矩阵构建对应安装包。

本分支实测打包情况（详见项目变更记录 `release-artifact-report.json`）：
- macOS arm64 完整 DMG + ZIP + `latest-mac.yml` + blockmap 已构建，DMG 挂载、ZIP 解压、本机原生 arm64 启动业务、本地子进程架构（arm64）和优雅退出均已实测通过；
- macOS x64 交叉打包（DMG/ZIP）完成，`lipo` 核对主二进制与 Helper 均为 x86_64，并在 Apple Silicon Rosetta 2 下启动实测业务通过（未在原生 Intel 硬件复核）；
- Windows x64 `--dir` 目录包与 ASAR 子进程入口/共享块/exceljs 核对通过；Windows NSIS 在 macOS 交叉构建因 NSIS stub 环境缺失未成功，且本机无 Windows 运行环境，故 Windows 安装包安装/启动/自动更新未通过验收；
- 正式代码签名证书（含固定 DR 的自签证书或 Developer ID）下的 `electron-updater` 重启安装未在本机验证（本机无签名证书），AC10 整体标记为未通过验收（见交付验收记录）。

安装包统一命名为 `ims-desktop-<version>-<os>-<arch>.<ext>`（由 `electron-builder.yml` 的 `artifactName` 生成，避免中文文件名在分发链接中编码），例如 `ims-desktop-0.10.1-mac-arm64.dmg`、`ims-desktop-0.10.1-win-x64.exe`。

本次不包含 Apple 公证。macOS 未签名或未受信任证书签名的应用可能受到 Gatekeeper 限制（首次打开可右键选择「打开」，或执行 `xattr -cr /Applications/货品管理.app`）。macOS 自动更新要求应用使用固定证书签名：支持通过自签证书完成（详见 [release.md](release.md) 的「自动更新」章节）；CI 未配置 `CSC_LINK` secret 时保持未签名构建（`CSC_IDENTITY_AUTO_DISCOVERY=false`），Windows NSIS 未签名也可自动更新。

**验证包与正式更新源隔离**：所有本地验证脚本及 CI PR/手动测试构建均固定传 `--publish never`，绝不会把测试包或 `latest*.yml` 上传到 GitHub Release 正式更新源；只有推送符合 `package.json` `version` 的 `vX.Y.Z` 正式标签触发的 CI release job 才会合并双架构 `latest-mac.yml` 并上传正式 Release。
