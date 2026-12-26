# 打包

```bash
pnpm run dist:mac
pnpm run dist:win
pnpm run dist:linux
```

- macOS：DMG、ZIP
- Windows：NSIS
- Linux：AppImage

安装包输出到 `release/`。本地应在目标平台或配置好的 CI 环境构建对应安装包；当前初始化只在 macOS 上验证 DMG 和 ZIP。

安装包统一命名为 `ims-desktop-<version>-<os>-<arch>.<ext>`（由 `electron-builder.yml` 的 `artifactName` 生成，避免中文文件名在分发链接中编码），例如 `ims-desktop-0.10.1-mac-arm64.dmg`、`ims-desktop-0.10.1-win-x64.exe`。

本次不包含 Apple 公证。macOS 未签名或未受信任证书签名的应用可能受到 Gatekeeper 限制（首次打开可右键选择「打开」，或执行 `xattr -cr /Applications/货品管理.app`）。macOS 自动更新要求应用使用固定证书签名：支持通过自签证书完成（详见 [release.md](release.md) 的「自动更新」章节）；CI 未配置 `CSC_LINK` secret 时保持未签名构建（`CSC_IDENTITY_AUTO_DISCOVERY=false`），Windows NSIS 未签名也可自动更新。
