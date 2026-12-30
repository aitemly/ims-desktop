# 数据源切换（统一 Adapter 与可选数据源）

主进程内置一个与 Electron 无关的 `DataSourceManager`（`packages/adapter/src/router.ts`），统一裁决货品请求的路由：`goods:*` 通道只注册一次并始终委托给它，业务请求不接受调用方自报的数据源；生产本地实现由运行在独立 Utility Process 子进程中的 `LocalService` 经宿主 RPC 适配提供（`src/main/local-process/runtime.ts` 与 `rpc-client.ts`），SQL 与图片文件只在子进程内执行；纯远端和无源变体完全不注入本地后端。切换时会等待在途写入结束（默认最长 30 秒，超时只取消本次切换、不取消已发出的写入）、拒绝新操作（`DATA_SOURCE_BUSY`）、先持久化再提交状态，并使切换前世代的读取结果以 `STALE_DATA_SOURCE` 作废；切换失败时活动数据源、世代和已保存的值都保持不变。已选数据源保存在应用配置库 `ims-app.db` 的 `app_metadata.active_data_source` 键（本地业务库中的同名历史键不再作为权威）；持久化为 `remote` 时即使远端未连接或后端未注入也保持远端状态页，要求显式切回本地，绝不静默回退本地。切换流程为 `checking → draining → committing`：先由主进程生成随机 `switchRequestId` 向所有存活窗口发出预检查（Renderer 汇总货品表单、库存、删除确认、导入导出与设置脏输入；只接受匹配窗口 ID 与请求 ID 的回复，窗口销毁视为无阻塞，默认 10 秒未回复取消切换而不默认无脏数据），再主动 `AbortController` 取消旧世代读请求（远端列表/箱规请求透传 `AbortSignal`，读取消/旧世代结果统一按 `STALE_DATA_SOURCE` 处理，仍在挂载的工作区在切换落定后自动重取查询，写请求绝不主动 abort）并等待写入租约结束，可选执行目标最终验证后再持久化提交。`WorkspaceGate` 以 `generation` 为 key 重挂载业务工作区内容，重置搜索/分页/排序/选择/弹窗/toast/撤销状态；`SettingsProvider`/`UpdateProvider` 位于 `WorkspaceGate` 之外（因此设置页在工作区未挂载时也可达，且切换世代时不丢失已打开的设置外壳），`RemoteProvider` 也不重挂载。远端会话 `401` 失效时保持 `active=remote`、推进世代取消旧读并卸载业务工作区，绝不静默切回本地。远端写入出现超时/连接中断等 `OUTCOME_UNKNOWN` 时不自动重试，管理器累计 `unknownOutcomeCount`（跨切换保留提示）并在界面提示“结果未确认、确认前请勿重复提交”，提供仅重查列表的“刷新核对”和核对后清除计数。多窗口预检查协调器与 `SwitchGuardRegistry` 已接入生产 IPC 与 Bridge。

**默认生产构建已开放本地/远端双数据源（默认本地数据源）。** 当前行为：
- `DataSourceManager` 在创建时接收固定的 `backends` 和 `transfer` 映射。读写统一返回 Promise，写入在调用后端前登记。切换时先检查迁移与未确认写入，再执行窗口检查、等待写入结束和验证目标，最后复查阻塞条件并持久化。
- 已保存的选择保持原值，即便所选后端不可用。只有缺少选择时才使用当前入口的默认值。存储读取失败或值非法时，`active` 为 `null`，等待用户明确选择。
- `DataSourceState.capabilities`：本地与远端默认均为 `goods/stock/images/undo/importExcel/exportExcel = true`，仅 `firstMigration` 在远端为 false。`importExcel` 还要求对应导入 transfer 已注册，管理器才向界面报告为 true；未注册或切换中硬拒绝，绝不回退本地。
- 标准入口默认注入远端会话后端和远端导入 transfer，默认本地激活。标准入口可用环境变量 `IMS_ENABLE_REMOTE_DATA=0` 显式关闭远端后端；纯远端入口默认远端激活且不装配本地服务；无源入口不注入任何业务后端。
- 远端撤销由 `POST /undo` 执行，Token+上下文隔离；远端 Excel 模板由共享 `@ims/excel-import` 直接生成，导入预览由服务端生成并保存 15 分钟。两者均通过会话感知远端适配器访问 `ims-service`，会话变化时丢弃旧适配器与 ETag 缓存。本地业务继续在 Utility Process 子进程运行。
- 远端图片协议 `ims-image://` 按 host 分流：`local` 走子进程受限读取，`remote/<uuid>` 由 `RemoteImageResolver` 携带当前会话读取并做有界缓存；失败绝不回退本地图片。首次迁移仍为本地到远端复制，迁移后独立，成功后由用户显式决定何时切换。

## 生产开关复核与故障回退速查

- **正式标准入口（`src/main/index.ts`）**：本地服务默认启用、默认激活本地；远端业务后端和远端导入 transfer 默认注入，远端登录后即可经切换屏障切换。`IMS_ENABLE_REMOTE_DATA=0` 仅作为显式回退开关。`IMS_LOCAL_SERVICE=disabled` 仍只供内部测试。
- **独立变体入口**：纯远端 `remote-only` 默认仅远端、无本地子进程；双源验证 `dual-source` 同时注入两者；无源 `no-source` 默认 `active=null` 且不注入业务后端。正式打包流水线固定执行默认 `pnpm run build`。
- 会话安全：生产默认使用 Electron `safeStorage` 加密文件持久化远端 Token（仅主进程）；`IMS_REMOTE_SESSION_PERSISTENCE=memory` 供无头自动化选择内存会话。

| 故障场景 | 当前恢复行为 |
| --- | --- |
| 本地子进程崩溃/断连 | 拒绝并清空在途请求，在途写报 `OUTCOME_UNKNOWN`（不重放）；确认旧进程退出后重启新子进程核对业务库；本地未提交表单草稿保留，恢复后后台重查列表；远端活动源不受影响。 |
| 本地写超时（未决写未确认） | 立即报 `OUTCOME_UNKNOWN`，在子进程完成写并返回响应前 `switchBlocker` 拒绝切换数据源绕过未决写；迟到响应只解除跟踪不改写调用方结果。 |
| 安装前关停失败（`beforeInstall`） | 子进程停机未干净完成时中止 `quitAndInstall` 并返回失败；自动尝试恢复本地子进程，应用仍在运行时业务不受影响，可稍后重试安装。 |
| 远端断网/401/版本冲突 | 保持 `active='remote'`，不回退读取或写入本地目录；401 自动置远端为 `unauthenticated` 并推进世代卸载旧远端工作区；版本冲突返回 `{ ok: false }` 不覆盖远端并发修改。 |
| 已有应用配置库损坏 | 锁定业务入口并提示修复 `ims-app.db`。 |
