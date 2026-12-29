# SQLite 数据库

自前后端分离 Task 04 起，应用使用**两个相互独立的 SQLite 文件**（均在 `app.getPath('userData')` 下，默认目录为 `appData/IMS Local`）：

| 文件 | 角色与生命周期 | 存放内容 |
| --- | --- | --- |
| `ims-app.db`（macOS 默认 `~/Library/Application Support/IMS Local/ims-app.db`） | **应用配置库**：启动时总是初始化，由应用宿主/平台层管理；是应用锁、偏好、远端连接配置与已选数据源的**唯一权威来源** | `auth_user`（可选登录账号、scrypt 哈希、`password_version`）、`app_settings`（`auth.loginEnabled`、`update.autoCheck`、`remote.serviceUrl`、`remote.username` 等）、`app_metadata`（仅 `active_data_source`）、内部 `app_storage_meta` / `app_storage_migrations` |
| `ims-local.db`（同目录） | **本地业务库**：自 Task 08 起由 Electron **Utility Process 独立子进程**中的 `@ims/local-service` `LocalService` 实例拥有唯一连接（迁移 001–014 与图片文件存储）；子进程在启动握手完成时不打开业务库，在首次本地业务/迁移请求时**懒加载**，进程崩溃重启后在新实例重开核对。主进程**不持有业务库连接**。纯远端启动既不启动本地子进程也不创建/打开本地业务库 | `goods`、`goods_colors`、历史 `app_settings`/`auth_user`（014 后仅作历史兼容留存，**不再是应用锁/设置权威来源**）、本地 `app_metadata`（`last_opened_at`、`migration_source_instance_id`、`first_migration_pointer`、历史遗留 `active_data_source`） |

同目录另有独立完成标记文件 `ims-app.migration.json`（与 `ims-app.db` 内的 `store_instance_id` 双向校验）：用于区分“首次尚未迁移完成”与“迁移完成后应用库丢失/被替换”。后者会**保持应用锁定并提示恢复**（使用不落盘的内存句柄提供锁定恢复页），绝不回退读取旧 `ims-local.db` 导致免登录或旧密码误恢复。旧业务库一次性导入使用 `node:sqlite` `readOnly: true` 连接与单只读事务读取（正确处理 WAL），不写标记前的事务失败不会留下会被当作权威的半成品。

Token 与加密远端会话仍保存在原 `remote-session.enc`（配合 `safeStorage`），与本地应用锁生命周期相互独立。

以下为本地业务库 `ims-local.db` 的表与迁移历史说明（其中历史 `auth_user`/`app_settings` 自配置分离后不再作为应用锁和全局设置的读写入口）：

- `auth_user`：历史业务库内的认证表（权威数据已迁至 `ims-app.db`），结构为单个可选本地账号、scrypt 密码哈希和密码版本
- `app_settings`：历史业务库内的设置表（`ims-app.db` 中的同名表才是当前应用设置权威表）
- `goods`：货号（货品主字段，必填且唯一）、货品名称、主图文件名、默认单价，以及包装属性：箱规、体积、容量、重量
- `goods_colors`：颜色编码（全局唯一）、颜色名称、色值（`#RRGGBB`）、缩略图文件名、库存、单价、重量，随货品级联删除

新增颜色时会填入货品当前的默认单价和重量，库存默认为 0；颜色属性可独立修改，之后修改货品默认属性不会覆盖已有颜色。货品库存为全部颜色库存之和，由系统计算，不单独存储或编辑。

箱规按 `长*宽*高` 填写，例如 `75*44*74`，尺寸单位为 cm，非负且最多四位小数。体积单位为 m³，由厘米尺寸的长、宽、高相乘后除以 1,000,000，并舍入到四位小数，表单和 Excel 模板均不允许人工输入体积；重量单位为 g，最多四位小数。输入、页面、导入预览、Excel 和 PDF 显示时去掉末尾无效的零，例如 `0.0040` 显示为 `0.004`，零显示为 `0`。容量表示每箱能装多少个货品，必须为非负整数，0 表示未设置。所需箱数 = ⌈货品总库存 ÷ 容量⌉，按各颜色总库存合并计算；容量未设置时显示「—」，已设置且库存为 0 时为 0 箱。库存必须为非负整数，其余数值也不能为负数。

升级至迁移版本 3 时，已有货品与颜色的新增字段均初始化为 0，原有信息和图片保持不变。迁移版本 9 将历史货品与颜色的重量、体积舍入到四位小数。迁移版本 10 为货品和颜色增加空箱规，历史体积保持不变；空箱规的旧记录在填写箱规后自动重算体积，清空已有箱规则体积归零。

迁移版本 11 移除颜色箱规、体积，货品体积从 cm³ 换算为 m³，新增容量默认值 0；其余颜色属性保留。表单、列表和卡片通过「包装属性」分组展示货品的箱规、体积、容量、所需箱数和重量。

迁移版本 12 新增 `auth_user` 表；迁移版本 13 新增 `app_settings`；迁移版本 14 重建认证表并退役首次强制改密逻辑。从未个性化过的旧 `admin` 种子账号会被移除，升级为默认免登录；已经设置过密码的账号及其哈希、密码版本会保留，并自动开启登录，避免升级后降低保护。业务表和货品数据不受这些认证迁移影响。回滚说明：应用具有「数据库 schema 版本高于内置最高迁移版本即拒绝启动」的保护，升级到 v14 后不能直接回滚到旧构建；需要回滚时请停止应用并恢复升级前的数据库备份，或改发支持 v14 的构建，恢复备份会丢失备份之后的业务变更。

新增和编辑货品时，箱规输入框提供数据库中已有有效箱规的下拉建议，规范格式并去重，覆盖全部货品；每次打开表单重新读取。仍可手动输入新的箱规，并沿用格式校验和体积自动计算。

`pnpm test` 使用临时数据库验证迁移、货品与颜色属性保存、默认值填充、库存汇总、数值校验和组件渲染，不使用应用的实际数据库。

应用配置库 `ims-app.db` 在首次创建或兼容迁移时会在事务提交后关闭重开做完整性校验，成功后才原子写入 `ims-app.migration.json`；若旧库配置无法确认（版本高于 v14、凭据矛盾、哈希损坏、非 SQLite 文件或读取失败），应用保持锁定并显示恢复提示而不启动业务数据访问。本地业务库 `ims-local.db` 初始化失败只影响本地业务读取（如导入/查询报错），不会阻断应用锁、设置或远端配置。

## 独立本地服务包（@ims/local-service）

自 Task 06 起，业务库连接、001–014 历史迁移、历史 scrypt 密码函数（供 012 迁移兼容）、货品/颜色/库存/箱规事务、批量校验与导入计划、实例内撤销栈和图片文件存储均位于 workspace 包 `packages/local-service`（`@ims/local-service`）内。自 Task 07 起包内还包含 Excel 导入解析/归档限制/导入预览（`import-excel.ts`，依赖纯 Node 的 `exceljs` 与色名匹配库 `@lostelk/nearest-color`）及受限迁移暂存实现；**仍不导入 Electron、React、主进程或远端实现**，不监听任何 HTTP 端口。

`createLocalService({ dataDir })` 按实例创建服务（构造函数不触碰磁盘）；`initialize()` 负责迁移数据库、迁移旧 `product-images` 图片目录并清理图片回收区（幂等），`close()` 关闭实例连接并清空实例撤销栈（幂等）。Task 08 起生产主进程装配（`src/main/bootstrap.ts`）不再创建或持有主进程内 `LocalService` 实例，也不再调用 `closeDatabase()`/`getDatabase()`；业务库的唯一连接在 Electron Utility Process 子进程内（子进程入口 `out/main/local-service-child.js`，由 `src/main/local-process/child-entry.ts` 构建）。Task 09 起 `src/main` 已彻底移除同进程业务库兼容模块（删除 `src/main/database.ts`、`local-service-host.ts`、`src/main/migrations/` 迁移转发与 `goods.ts` 中的本地实现转发）：`src/main/goods.ts` 只保留纯 `registerGoodsHandlers(dispatcher)`，生产 IPC 与数据源调度全部经 `DataSourceManager` 走子进程 RPC 后端。本地图片协议（`src/main/image-protocol.ts`）未注入 `resolveLocalImage` 时 `local` 分支一律返回 404，生产 `local` 读取经 `image.read` RPC 代理。显式纯本地单测改用 `tests/helpers/in-process-local.ts`（测试专用夹具，生产严禁引用）与 `@ims/local-service` 子路径导入。`src/main/password.ts` 为主进程应用锁的纯 `node:crypto` scrypt 实现（与本地服务 012 迁移哈希格式完全一致，附跨模块交叉验证单测），不引用本地服务包。业务库中的历史 `auth_user` / `app_settings` 表仅供 001–014 迁移兼容保留，绝不作为应用锁权威（应用锁权威在 `ims-app.db`）。

货品主图保存在 `app.getPath('userData')/goods-images/`，文件名由应用按 UUID 生成（内容不可变）。界面通过自定义 `ims-image://` 协议读取：宿主协议边界只做会话鉴权、主机/扩展名白名单和 Response 构造，不创建目录、不改名目录也不触碰文件路径；`local` 分支经 RPC 向子进程请求 `image.read` 受限字节与 MIME（子进程内部调用 `readImageData`），`remote/<image-uuid>` 由 `RemoteImageResolver` 按当前远端会话 Token 与 generation 鉴权读取（会话/世代变化中止并返回 410/401）。旧 `product-images` 目录迁移只在子进程内 `LocalService.initialize()` 首次打开业务库时发生，协议读取只按只读兜底查找旧目录文件。替换或移除主图、删除货品时会删除旧图片文件。

每种颜色可上传缩略图作为颜色值，支持 PNG、JPG、WebP、GIF，单张不超过 10 MB；列表和卡片优先显示图片色样，无图片或图片加载失败时显示备用色值。颜色缩略图与货品主图存放于同一图片目录。替换、移除缩略图，删除颜色或货品时会清理对应文件；取消编辑不写入图片，保存失败会回收新上传文件并保留原图片。

色值来源分为「自动生成」「手动选色」「手动输入」，会随颜色记录保存。新增颜色默认为自动值 `#000000`；自动色值会在上传、更换或粘贴缩略图时，从图片宽、高各自中间 50% 的区域提取出现最多的 RGB 色值，忽略全透明像素，即使已提取为非黑色也会继续随图更新。点击选色控件或手动输入后固定色值，包括人工设置的 `#000000`；点击颜色区块关闭按钮旁的「恢复自动匹配」图标并确认后，同时恢复色值与名称的自动模式，立即按当前色值重新生成名称，并在后续换图时自动更新两者。

提取期间暂不能保存，手动修改色值、移除图片或更换图片后，较早的提取结果不会覆盖当前操作；提取失败或中央区域完全透明时保留当前色值。迁移版本 7 新增 `color_hex_source`，历史数据无法追溯来源，按手动输入保留；Excel 导入不改变未修改色值的来源，新建或修改色值时记为手动输入。

生成或修改有效色值时，使用公开库 [`@lostelk/nearest-color`](https://github.com/LostElkByte/nearest-color) 的中文调色板匹配最近色名，自动填入颜色名称，完全在本地运行。自动名称随色值更新，包括缩略图取色和手动输入或选择的色值；手动编辑名称后保留该名称。迁移版本 8 保存 `color_name_source`，已有非空名称按手动名称保留，空名称可在后续取色时自动补全。

迁移版本 6 为 `goods_colors` 新增 `image_file` 字段，旧记录默认无缩略图，继续使用原有色值；颜色接口返回 `imageUrl`，编辑原有颜色时携带其 `id`，通过 `image` 指定保留、替换或移除。无 `id` 的颜色作为新记录保存。

迁移版本 4 将旧业务表原地更名为 `goods`、`goods_skus`，关联字段改为 `goods_id`。迁移版本 5 再将明细表原地更名为 `goods_colors`，同步更新关联索引，保留记录、编码唯一约束、库存、排序和外键关系。原有图片目录自动迁移至 `goods-images/`；若新旧目录同时存在，旧图片仍可读取。历史迁移中的旧名称保留，仅用于兼容升级。当前代码、接口、组件和样式统一使用 `Goods / goods`、`Color / color` 命名，货品及保存参数通过 `colors` 字段传递颜色明细。渲染进程通过 `window.goodsApi` 调用 `goods:*` 通道，保存结果使用 `goods` 字段。

迁移注册版本必须为正整数、唯一且严格递增。若数据库已应用的版本高于当前应用内置的最高迁移版本，应用会在执行迁移或写入元数据前拒绝启动。

## 升级备份与回退约束（对应实施计划 §5.2，已由回退演练测试覆盖）

- **配置权威分离后的数据位置**：应用锁、凭据版本、全局设置、远端连接配置与已选数据源全部以 `ims-app.db`（及 `ims-app.migration.json` 完成标记）为权威；业务库 `ims-local.db` 只存业务数据与历史兼容 `auth_user`/`app_settings` 表（迁移完成后旧配置表停止写入）。
- **禁止的降级方式**：不得用升级前备份的旧 `ims-local.db` 单独覆盖正在使用新 `ims-app.db` 的目录，也不得用旧业务库快照覆盖已产生新业务数据的 `ims-local.db` 来“回退版本”。这类半套覆盖会造成新配置与新业务数据错配，或丢失已写入的业务记录。
- **安全的离线全量备份与兼容回退步骤**：
  1. 完全退出应用并确认本地 Utility Process 子进程已终止（无进程持有 SQLite 文件）；
  2. 将整个用户数据目录（含 `ims-app.db`、可能的 `-wal`/`-shm`（已正常退出时应已 checkpoint）、`ims-app.migration.json`、`ims-local.db` 和 `goods-images/`）完整复制到离线备份目录；
  3. 回退到**仍能读取当前 `ims-app.db` 与当前业务 schema 版本**的兼容修复版时，若需回到备份时刻状态，应在停机状态下把整个 `userData` 目录用备份完整替换（恢复备份时刻的配置、密码、业务数据与图片的一致组合）；
  4. 若新版本已将数据库 schema 升级到超出目标旧版支持的最高迁移版本，旧版的 `LocalService` 迁移器与兼容读取器都会拒绝启动（超版本保护，不执行降级 SQL、不改库字节）——按 `docs/release.md` 版本规则将此类版本作为不兼容（MAJOR）升级单独评估与确认，不做原地强行降级。
- 对应自动化演练：`tests/rollback-drills.test.mjs`（`pnpm run test:rollback-drills`）实测提交前写入失败原库 SHA-256 不变、重试成功且 `password_version` 保留、改密码后重启不复活旧密码、整目录离线备份恢复密码与业务行一致、超版本（v99）业务库拒写且文件哈希不变。
