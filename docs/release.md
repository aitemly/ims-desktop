# 版本号规则与 CI 发布

## 版本号更新规则（SemVer）

正式版本号的唯一来源是 `package.json` 的 `version` 字段，采用语义化版本 `MAJOR.MINOR.PATCH`：

- **PATCH（补丁号）**：向后兼容的缺陷修复、文案/样式微调、测试补充等，使用 `pnpm version patch`。
- **MINOR（次版本号）**：向后兼容的新功能或较大功能迭代，使用 `pnpm version minor`；PATCH 归零。
- **MAJOR（主版本号）**：不兼容的架构调整或数据格式变更（例如旧版本无法读取升级后的数据库、升级后不能回退旧构建等），使用 `pnpm version major`；MINOR 和 PATCH 归零。
- 每次正式发版必须递增版本号，不允许复用或移动已推送的 `vX.Y.Z` 标签；历史发布提交使用 `chore(release): X.Y.Z` 格式。若合并到 `main` 的 PR 中版本号有变化，`auto-release-tag.yml` 会自动创建 `vX.Y.Z` 标签；标签已存在或版本号非正式版格式时工作流报错提示人工处理。
- CI 中的测试包不修改仓库内的 `package.json`，而是通过 electron-builder 的 `-c.extraMetadata.version` 临时注入版本号。

## GitHub Actions 自动打包与发布（`.github/workflows/build-release.yml`）

构建平台矩阵：macOS ARM64（`dmg` + `zip`）、macOS x64（`dmg` + `zip`）、Windows x64（`nsis`）。所有构建前先在 `ubuntu-24.04` 上执行 `pnpm run typecheck`、`pnpm run test:boundaries`（依赖方向与四入口静态依赖图边界）和 `pnpm test` 质量门禁。标准发布包使用 `pnpm run build` 编译标准桌面入口（含本地 Utility Process 子进程入口），四变体独立编译与物理排除本地包冷安装检查另由 `.github/workflows/variant-isolation.yml` 门禁执行。所有运行环境均为 Node `24.19.0`、pnpm `12.14.0`（由 `packageManager` 字段声明）。

1. **PR（合并请求）→ 测试包**
   - 触发时机：PR 创建、更新（新提交推送）、重新打开，以及在 Actions 页面手动触发（`workflow_dispatch`）。
   - 版本号：`<package.json version>-pr.<PR号>.<run_number>`（合法 SemVer 预发布版本，例如 `0.10.0-pr.12.34`；手动触发为 `-dev.<run_number>`）。同一 PR 再次推送会自动取消上一次未完成的测试包构建。
   - 产出：每个平台的安装包作为 GitHub Actions Artifact 上传（保留 **7 天**），构建时固定 `--publish never`，**不发布到 GitHub Releases，也不进入正式自动更新源**；`release/*.yml` 仅随 Artifact 供下载核对。workflow 自动在 PR 下创建或更新一条评论，列出各平台产物下载链接和构建记录。

2. **Release（正式版）→ 正式包**
   - 触发方式一（自动打标签）：PR 合并到 `main` 时，`.github/workflows/auto-release-tag.yml` 对比合并前后 `package.json` 的 `version`；发生变化时校验其为正式版 `X.Y.Z` 格式、标签 `vX.Y.Z` 远端尚不存在，随后在该合并提交上推送 `vX.Y.Z` 标签，并在该标签 ref 上触发 `build-release.yml` 正式构建（因 GitHub 限制，默认 `GITHUB_TOKEN` 推送的标签不会触发 `on: push` workflow，故由工作流显式触发 `workflow_dispatch`）。
   - 触发方式二（手动推标签）：推送符合 `v*` 的 Git 标签。正式版标签严格为 `vX.Y.Z`（如 `v0.10.1`），且 CI 会强制校验标签版本与 `package.json` 的 `version` 完全一致，不一致直接失败。
   - 触发方式三（手动重跑标签构建）：在现有标签 ref 上手动触发 `build-release.yml`（`gh workflow run build-release.yml --ref v0.11.1`），同样按正式版流程校验版本并发布 Release；在分支 ref 上手动触发仍构建 `-dev.<run_number>` 测试包。
   - 手动推标签的标准发布步骤（在干净的 main 或发布分支上）：

     ```bash
     # 1. 递增版本号（patch 可替换为 minor / major），不自动打 tag
     pnpm version patch --no-git-tag-version

     # 2. 提交版本更新（获取新的版本号，例如 0.10.1）
     VERSION=$(node -p "require('./package.json').version")
     git add package.json
     git commit -m "chore(release): ${VERSION}"

     # 3. 合并到 main 后，在 main 的最新提交上打标签并推送
     git tag "v${VERSION}"
     git push origin main "v${VERSION}"
     ```

   - 产出：构建全部平台正式安装包（无预发布后缀），自动创建 GitHub Release（标题为标签名），通过 `--generate-notes` 自动生成发布说明并上传 `.dmg`、`.zip`、`.exe` 安装包；若该标签的 Release 已存在（如重跑 workflow），则覆盖上传同名安装包，不重复创建 Release。

## 自动更新（electron-updater + GitHub Releases）

客户端集成 `electron-updater`（GitHub provider：`aitemly/ims-desktop`），`electron-builder.yml` 中配置了 `publish`，打包时会自动生成 `app-update.yml`、`latest-mac.yml` / `latest.yml` 及 `.blockmap`。`version` 唯一来源为 `package.json`（`appId = com.ims.local`、`artifactName` 模板不变）；本地架构调整不改变版本号规则与更新源配置。

### 客户端行为

- 只检查正式版（`allowPrerelease=false`、`allowDowngrade=false`）。GitHub 上标记为 Pre-release 的版本不会推送，Draft Release 不参与更新。
- **不会自动下载，也不会在退出时自动安装**：仅提示发现新版本，由用户点击「立即下载」，下载完成后手动点击「重启并安装」。
- 「自动检查更新」开关位于 设置 → 版本与更新（`update.autoCheck`，默认开启），关闭后只保留手动「检查更新」。
- 顶栏左侧版本号按钮始终显示当前版本；发现新版本时高亮并带圆点，点击直达「版本与更新」设置区块。全局更新横幅支持「暂不提醒」（仅本次运行内忽略该版本号）。
- 未打包的开发运行（`pnpm dev`）禁用更新检查，界面上显示当前版本但提示开发环境不可用。

### CI 发布调整

1. **更新元数据入包并上传**：每个平台构建 artifact 现在额外包含 `*.yml` 与 `*.blockmap`。
2. **多架构 `latest-mac.yml` 合并**：`mac-arm64` 与 `mac-x64` 分属不同 job，各自生成的 `latest-mac.yml` 只含本架构文件。`release` job 使用 `scripts/merge-update-manifests.mjs` 合并 `files` 列表（版本号必须一致，同一 `url` 的 `sha512` 冲突直接报错），不能简单覆盖。
3. **先草稿后公开**：`release` job 先创建/复用 Draft Release，把 `.dmg/.zip/.exe/.yml/.blockmap` 全部上传（`--clobber`）后再转为公开 Release，避免客户端拉到缺少安装包的 `latest*.yml`。
4. 检查更新通过 GitHub 网页与 Atom feed 获取标签（不占 GitHub API 配额），公开仓库无需用户配置 Token。要求网络可访问 `github.com`。

### macOS 代码签名（自签证书，自动更新前提）

Squirrel.Mac 强制要求应用已签名，并且更新包的 Designated Requirement（DR）与运行中的应用一致。**未签名或 ad-hoc 签名的应用无法使用自动更新**（DR 退化为每次构建都变化的 cdhash）。

项目使用**自签证书**满足 Squirrel.Mac 的稳定 DR 要求（代价：Gatekeeper 首次安装仍需用户右键「打开」或执行 `xattr -cr /Applications/货品管理.app` 放行一次，后续自动更新不再触发首次安装提示）：

```bash
# 1. 生成证书（只需生成一次！妥善离线备份 p12 与密码，切勿提交进仓库）
export P12_PASSWORD='设置一个非空密码'
./scripts/generate-mac-selfsigned-cert.sh build/selfsigned-cert

# 2. 将 p12 转为 base64，配置到 GitHub 仓库 Settings → Secrets and variables → Actions
base64 -i build/selfsigned-cert/ims-updater.p12 | pbcopy
#   Secret 名：CSC_LINK         → 粘贴 base64 字符串
#   Secret 名：CSC_KEY_PASSWORD → 上面的 P12_PASSWORD
```

- CI 检测到 `CSC_LINK` 时，先提取公钥证书并通过 `sudo security add-trusted-cert` 加入 runner 的系统信任根（否则自签证书会被 `security find-identity -v` 判为 `CSSMERR_TP_NOT_TRUSTED` 而跳过签名），electron-builder 随后从 `CSC_LINK` 导入的同一证书即可通过 `find-identity -v` 校验。未配置 `CSC_LINK` 时仍构建未签名包（Windows 未签名包仍可自动更新，首次安装可能有 SmartScreen 提示）。
- PR 测试包也会签名以验证签名链路（`CSC_FOR_PULL_REQUEST=true`）；仅限同仓库 PR 可信时启用，若将来接受外部 fork PR 需移除该设置，避免外部 PR 通过构建日志/产物接触签名身份。
- electron-builder 需要 **>= 26.16.1**（当前锁定 26.18.1）：旧版 `app-builder-lib` 把 `CSC_KEY_PASSWORD` 误传为 `security set-key-partition-list -k` 的钥匙串密码，在 macOS 26.6 的 `macos-latest` runner 上报 `SecKeychainUnlock: The user name or passphrase you entered is not correct` 导致签名失败。
- **证书不可更换/不可重生成**：更换证书后 `certificate root` 指纹改变，所有老用户自动更新时都会因签名校验失败而拒绝安装，必须手动下载安装一次新包。脚本生成的证书有效期为 10 年。
- **升级发布前验证**：首次启用签名后，先用两个连续的自签版本实测「旧版检查更新 → 下载 → 重启并安装」全链路。

### 本地端到端验证 feed（可选）

支持通过环境变量 `IMS_UPDATE_FEED_URL` 将更新源临时指向本机回环地址（仅允许 `localhost` / `127.0.0.1` / `[::1]`，外网地址会被忽略）：

1. 用 electron-builder 打出两个不同 `version`（或 `-c.extraMetadata.version=0.11.0`）的 mac zip / win nsis 包，取新版本的 `latest-mac.yml` / `latest.yml` 与安装包放到同一目录 `feed/`（同时备好旧版本的安装包用于运行）。
2. 在 `feed/` 目录启动本地静态服务：`python3 -m http.server 8765 --bind 127.0.0.1`。
3. 直接从 shell 启动旧版本打包应用的可执行文件并注入环境变量（macOS 的 `open` 不继承 shell 环境变量）：`IMS_UPDATE_FEED_URL=http://127.0.0.1:8765 "release/mac-arm64/货品管理.app/Contents/MacOS/货品管理"`。
