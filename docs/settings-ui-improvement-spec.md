# 设置界面改进规格（Settings UI Improvement Spec）

- 任务：t_61630882（只读审查，未改动任何应用代码）
- 代码基线：ims-desktop @ 工作树干净，pnpm build 通过（typecheck + electron-vite build）
- 审查方法：静态走查 + 真实 Electron 探针实测（真实 preload/IPC、隔离 userData，逐步截图并转储 DOM/焦点/ARIA 事实；本机 `sendInputEvent` 键盘事件被系统拒绝，Esc 以内联表单的真实 React `onKeyDown` 路径验证，抽屉级关闭以 X 按钮的同一 `onClose` 回调验证）

## 1. 现状架构

设置界面是右上角齿轮触发的右侧抽屉（原生 `<dialog>`，宽 420px，全高）：

- 入口：`src/renderer/src/App.tsx:402-411`（`.settings-trigger`，aria-label 随开关联动）
- 抽屉：`src/renderer/src/components/settings/SettingsDrawer.tsx`
- 区块注册表：`src/renderer/src/components/settings/registry.ts`（当前仅 1 个区块「账户与登录」→ `AccountLoginSection`）
- 区块组件：`src/renderer/src/components/settings/AccountLoginSection.tsx`（开关 + 启用/修改凭据内联表单 + 关闭登录危险确认）
- 控件：`src/renderer/src/components/settings/ToggleSwitch.tsx`（`role="switch"` 的 `<button>`）
- 状态：`src/renderer/src/components/settings/SettingsProvider.tsx`（get/onChanged/update/setCredentials/disableLogin）
- 校验：`src/renderer/src/components/settings/validate-credentials.ts`（与主进程凭据规则对齐）
- 持久化：`src/main/settings/{registry,store,index}.ts`（SQLite `app_settings` 表 + 注册表驱动投影）

实测确认健康的行为（实施时勿回归）：

- 抽屉打开时焦点落在首个可聚焦元素（关闭按钮），关闭后焦点归还触发按钮（原生 dialog 行为，专项探针验证）。
- 打开内联表单自动聚焦首个输入框；Esc 只关内联表单、不连带关抽屉（`handleInlineKeyDown` 拦截冒泡，实测生效）。
- 行内错误带 `aria-invalid`/`aria-describedby`，提交中按钮有 spinner + `aria-busy`，字段级禁用。
- 成功/失败 notice、`loadError` 重试态、空态文案齐全；实测全流程无渲染层 console error。
- 点击背板**不会**误关抽屉（对含未保存内容的抽屉是正确选择）。

## 2. 发现与建议清单

> 规模：S ≈ 单文件/数十行内；M ≈ 跨组件或需新增状态逻辑；L ≈ 结构性改动。

### ★1. 内联凭据表单的已填内容会被静默丢弃（脏状态无保护） — M

- **当前行为**：在「设置登录账户」表单填入用户名/密码后，按 Esc、点「取消」、或点抽屉 X 关闭，表单立即消失且无任何「放弃修改？」确认（探针实测：Esc 后表单关闭、抽屉保持打开、无确认出现）。抽屉关闭时整个区块重新挂载（`SettingsDrawer.tsx:80` 的 `open && sections.map(...)`），状态同样归零。触发点：`AccountLoginSection.tsx:76-99`（`closeCredentialForm`/`handleInlineKeyDown`）、`SettingsDrawer.tsx:40-41`。
- **建议行为**：表单存在未提交修改时，Esc/取消/关闭抽屉先弹出确认（可复用 `src/renderer/src/components/ConfirmDialog.tsx`，危险操作用 danger 样式），确认后才丢弃；无修改时保持现状直接关闭。dirty 判定可用「任一字段非初始值」。
- **理由**：这是设置页唯一会产生数据丢失的交互；密码输入成本 highest，误触 Esc（恰是表单内最自然的取消键）即全部重来。
- **涉及**：`AccountLoginSection.tsx`、`SettingsDrawer.tsx`、`ConfirmDialog.tsx`（复用）。

### ★2. 密码字段缺少可视性切换、规则提示与失焦校验 — S

- **当前行为**：密码/确认密码均为纯 `type="password"` 输入框（`AccountLoginSection.tsx:326-360`）；「8–128 位」规则只在提交报错后可见（`validate-credentials.ts:31-33`）；确认密码不一致也要提交后才提示。
- **建议行为**：
  1. 密码框右侧加「显示/隐藏」切换按钮（`aria-label` 成对、`type` 在 `password`/`text` 间切换，失焦不影响值）；
  2. 密码框下方常驻 hint：「8–128 位字符」；
  3. 确认密码框 `blur` 时若两端非空且不一致，即时给出 `confirmPassword` 错误（复用现有 `errors` 通道）。
- **理由**：开启登录是核心安全流程，当前规则不可见、错后才发现；显示切换是密码设置界面的普遍预期。
- **涉及**：`AccountLoginSection.tsx`、`styles.css`（眼睛图标可用现有 `Icon` 组件或新增）。

### ★3. 设置行文本不可点击，开关可点目标过小 — S

- **当前行为**：「密码登录」一行里只有右侧 38px 的开关可点；点击左侧文字/说明无任何反应（`AccountLoginSection.tsx:230-243`，`.settings-row-text` 未关联开关）。
- **建议行为**：整行（`.settings-row`）点击都可切换（busy/disabled 时除外），行 hover 出 `cursor: pointer` 或保持中性但确保 `aria` 关系正确；至少把行文本包成可点区域。开关本身维持 `role="switch"`。
- **理由**：行级 toggle 是系统设置页的通用模式，当前可点区域与视觉权重不匹配。
- **涉及**：`AccountLoginSection.tsx`、`ToggleSwitch.tsx`（可能需透传 `id` 并改由行处理点击）。

### ★4. 开关 ARIA 角色混用 + 标签重复朗读 — S

- **当前行为**：`ToggleSwitch` 是 `role="switch"`，但 `AccountLoginSection.tsx:239-240` 给它挂了 `aria-expanded`/`aria-controls`——ARIA 中 `switch` 不允许 `aria-expanded`（实测 toggle 在表单展开时输出 `aria-expanded="true"`）；同时行内 `<strong>密码登录</strong>`（:232）与开关 `aria-label="密码登录"`（:237）对屏幕复读机重复朗读。
- **建议行为**：从 switch 上移除 `aria-expanded`/`aria-controls`（展开关系对开关非必需，表单本身就是下一个可聚焦区域）；开关 `aria-label` 改为动作化描述（如「开启密码登录」）或在行文本与开关间建立 `aria-labelledby` 单一命名，消除重复。
- **理由**：角色混用会被 a11y 审计工具（axe）标记；重复命名增加噪声。
- **涉及**：`ToggleSwitch.tsx`（props 收窄）、`AccountLoginSection.tsx`。

### ★5. 导航高亮的 `aria-current` 值与 CSS 选择器不匹配（潜在 bug） — S

- **当前行为**：`SettingsDrawer.tsx:59` 输出 `aria-current="location"`，`styles.css:2788` 的选择器是 `.settings-drawer-nav button[aria-current='true']`。当前仅 1 个区块、导航列整体隐藏（`SettingsDrawer.tsx:53`），所以未暴露；一旦注册第 2 个区块，激活导航项将没有高亮样式。
- **建议行为**：统一取值——推荐把 TSX 改为 `aria-current="true"`（匹配现有 CSS），或改 CSS 选择器为 `[aria-current]`。任选其一，保持语义有效。
- **理由**：一行修复，消除扩展点上的定时炸弹。
- **涉及**：`SettingsDrawer.tsx` 或 `styles.css`。

### ★6. 服务端校验错误的焦点只覆盖两个字段 — S

- **当前行为**：`setCredentials` 返回带 `path` 的错误时，仅 `currentPassword`/`username` 会聚焦（`AccountLoginSection.tsx:170-176`）；`path` 为 `password`/`confirmPassword` 时错误渲染了但焦点不动，键盘与读屏用户需要自行定位。
- **建议行为**：为 `password`、`confirmPassword` 补 ref 并在错误命中时聚焦（结构上可复用一个字段→ref 映射，替代 if-else 链）。
- **理由**：与前端本地校验的聚焦行为（:150-155 同样只聚焦前两个字段——本地分支也建议一并覆盖）对齐。
- **涉及**：`AccountLoginSection.tsx`。

### ★7. 启用表单把「admin」作为值预填而非占位提示 — S

- **当前行为**：`openForm('enable')` 将用户名设为 `auth.username ?? 'admin'`（`AccountLoginSection.tsx:22,50`），输入框直接呈现可提交的 `admin`（截图 02 实证）。用户不改即保存，会得到默认账户名 `admin`。
- **建议行为**：免登录首次开启时用户名为空、以 `placeholder="admin"` 提示格式，并把「用户名为必填」纳入现有校验（校验器已覆盖空值报错，只是当前被预填绕过）；已有账户的编辑态维持回填。
- **理由**：预填默认值容易被误保存，形成可预期的弱账户名；placeholder 既保留引导又不产生实际值。
- **涉及**：`AccountLoginSection.tsx`（`openForm` 初值逻辑）。

### 8. 关闭登录确认期间的「正在关闭…」双重播报 — S

- **当前行为**：确认表单提交后，按钮内 spinner+「正在关闭…」(`AccountLoginSection.tsx:276-278`) 与表单外独立 `role="status"` 的「正在关闭…」(:244) 同时出现，屏幕复读机听到两次。
- **建议行为**：保留按钮内状态文本（按钮已 `aria-busy`），删除独立的 `role="status"` 行，或反之。
- **涉及**：`AccountLoginSection.tsx`。

### 9. 缺少打开设置的键盘快捷键 — S

- **当前行为**：仅能通过点击齿轮打开（`App.tsx:402-411`）。
- **建议行为**：加 `Cmd/Ctrl + ,` 全局快捷键（注意在输入框聚焦时不触发），与 macOS/主流桌面应用一致；快捷键只控制开关，不与撤销 ⌘Z 冲突。
- **涉及**：`App.tsx`。

### 10. 单区块下导航为死代码，且无滚动同步（scroll-spy） — M（随第 2 个区块落地时做）

- **当前行为**：导航列仅在区块数 >1 时渲染；nav 点击只做 `scrollIntoView` + 设置 `activeSection`（`SettingsDrawer.tsx:55-67`），用户滚动正文不会反向更新导航高亮。
- **建议行为**：随第二个设置区块加入时补 `IntersectionObserver` 滚动同步；同时评估当前「所有区块同页纵向排列 + 锚点跳转」是否仍是想要的导航模型（区块多时更常见的模型是「导航切换只显示一个区块」）。
- **涉及**：`SettingsDrawer.tsx`。

### 11. 渲染层 `update()` 通道无任何 UI 调用方 — S（整洁性）

- **当前行为**：`SettingsProvider` 暴露了 `update(patch)`（`SettingsProvider.tsx:81-90`），全仓库无任何组件使用；UI 只走 `setCredentials`/`disableLogin`。主进程 `settings:update` 通道及其防护逻辑仍被 `tests/settings.test.mjs` 直接覆盖。
- **建议行为**：二选一——（a）在 `SettingsContextValue` 上删除 `update` 并在注释说明「直接 PATCH 留给未来区块，当前一律走专用通道」；（b）保留但补注释。避免未来误用 `update({auth:{loginEnabled:true}})` 绕过前端交互流程（主进程有防护，不会出安全事故，但语义上不应作为 UI 路径）。
- **涉及**：`SettingsProvider.tsx`、（可选）`shared/settings.ts` 注释。

### 12. i18n：全部文案硬编码中文 — 记录为约束，暂不处理

- 整个应用（货品、认证、设置）均为硬编码中文，设置页与全局一致，**不构成不一致问题**。仅当未来出现多语言需求时统一抽离；本规格所有文案建议沿用现有中文风格。

## 3. 推荐实施范围（Top 7）

按用户影响排序，建议一次聚焦 PR 完成 ★1–★7：

| # | 条目 | 规模 | 主要文件 |
|---|------|------|----------|
| 1 | 脏状态丢弃保护 | M | AccountLoginSection.tsx / SettingsDrawer.tsx / ConfirmDialog.tsx |
| 2 | 密码可视切换 + 规则提示 + 失焦校验 | S | AccountLoginSection.tsx / styles.css |
| 3 | 设置行整行可切换 | S | AccountLoginSection.tsx / ToggleSwitch.tsx |
| 4 | switch 角色 ARIA 修正 + 去重复命名 | S | ToggleSwitch.tsx / AccountLoginSection.tsx |
| 5 | `aria-current` 值/CSS 对齐 | S | SettingsDrawer.tsx 或 styles.css |
| 6 | 错误聚焦覆盖 password/confirmPassword | S | AccountLoginSection.tsx |
| 7 | 用户名改 placeholder 预填 | S | AccountLoginSection.tsx |

★2/★3/★4/★6/★7 集中在 `AccountLoginSection.tsx`，建议同一 PR 内按 7→6→4→3→2 顺序修改以减少冲突；★1 触及抽屉关闭语义，单独提交更清晰。

条目 8（双重播报）可与 ★4 顺手合并；条目 9–11 留作后续小卡。

## 4. 验证方式

- 复跑本审计探针（临时文件，位于 hermes scratch：`settings-audit-probe.cjs`；仓库 `tests/catalog-ui.electron.cjs` 的 harness 模式相同）：`node_modules/.bin/electron <probe> $PWD`。
- 实现完成后：修改探针断言（如 Esc 后出现确认框）纳入 `tests/`，并跑 `pnpm test`（Node 单测）、`pnpm test:ui`（真实 Electron UI 回归）、`pnpm build`（typecheck + 构建）。
- 关键截图（探针实测产物）：`01-drawer-initial-passwordless`（初始抽屉）、`02-enable-form`（启用表单）、`03-mismatch-error`（行内错误）、`05-disable-confirm`（危险确认）。
