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

本次不包含代码签名和 Apple 公证。未签名、未公证的 macOS 应用可能受到 Gatekeeper 限制（首次打开可右键选择「打开」，或执行 `xattr -cr /Applications/货品管理.app`），正式分发前需要配置签名与公证。CI 构建同样未签名，通过环境变量 `CSC_IDENTITY_AUTO_DISCOVERY=false` 显式关闭证书探测。
