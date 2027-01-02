# 前端 localStorage/sessionStorage 清单与敏感数据策略（#2968，2027-01-02）

- 状态：🚧 进行中（已完成 38 个生产文件 / 96 个 storage 访问点的逐文件 / 逐 key 表达式登记、敏感数据策略与新增访问门禁；已新增统一 `StorageService`（命名空间/版本/TTL/legacyKey 迁移/fail-safe/清理）与单测；现有 38 文件的直接调用迁移与未设上限 key 的 TTL/清理接线仍待推进）
- 关联：Issue #2968；扫描口径 `client/src/**/*.ts(x)`（排除 tests/__tests__、*.test.*、*.d.ts）file owner：core-skeleton-governance；复审：2027-06-30
- 事实源：`.trae/architecture/frontend-storage-registry.json`

## 1. 清单（自动扫描，2027-01-02）

- 命中 **38 个生产文件 / 96 个访问点**（`localStorage`/`sessionStorage` 的 getItem/setItem/removeItem/clear/key 与 Object.keys 扫描）。
- 每文件登记 `owner` / `category` / `sensitivity` / `ttl` / `cleanup` 以及 `keys`（key 表达式 + 访问方式）：
  - **auth-token（credential）**：`authService.ts`（唯一写/清入口）、`httpUtils.ts`、`chatService.ts`、`sttStream.ts`、`voiceStore.ts`、`useMediaPreviewSrc.ts`（只读）；
  - **user-content**：chat draft（`useChatDraft`）、question outbox（`QuestionBlock`）、notes（`NotesPage`/`notesDraft`）、media cache（`thumbCache`/`useBatchAnalysis`）、task history（`taskHistoryStore`）、office chat（`OfficeChatPanel`/`officeChatSession`）、voice debug history；
  - **preference / ui-state**：侧栏、设置导航、项目/工作台偏好、帮助/用户页导航、floating geometry、i18n、各 zustand slice；
  - **diagnostics**：`logStore` 前端日志缓冲。
- 敏感数据策略（写入 registry `policy`）：
  - **credential**：auth token/auth user 的写入与清除仅允许 `authService.ts`；其余已登记 API 客户端仅可 `getItem` 读取；禁止日志/同步/导出；禁止新增凭据写入方或凭据类 key。
  - **user-content**：草稿/消息/笔记/分析结果/历史不得跨设备同步，必须有 TTL 或数量上限并提供显式清理入口。
  - **preference**：仅本机记忆，损坏/缺失回退默认，清空站点数据或显式重置可清理。
  - **diagnostics**：前端诊断缓冲非服务端审计事实源，须有界并在重置时清理。

## 2. 门禁

`app/tests/gates/frontendStorageRegistry.test.ts`：
- 真实仓库扫描 `client/src` 生产源码，要求每个 storage 访问文件与 key 表达式/访问方式都已在 registry 登记；
- 校验每项 owner/category/sensitivity/ttl/cleanup 非空与 keys 非空，文件存在；
- 凭据策略校验：非 `authService` 的 credential 文件只能 `getItem`；`sensitiveFiles` 与登记中的 credential 文件集合一致；
- 负向自证：新增未登记 key（`new-unregistered-key`）、未登记文件（`NewWidget.tsx`）必报。

验证：`bun test tests/gates/frontendStorageRegistry.test.ts` → **2 pass / 0 fail**（288 expects）。

## 3. 统一 StorageService（2027-01-02 新增）

- `shared/utils/storageService.ts`：
  - 命名空间 + 版本化 key：`<namespace>:v<version>:<name>`；
  - 统一 JSON envelope `{ v, value, exp? }`，TTL 过期读取返回 fallback 并清理 key；
  - `legacyKey` 一次性读取旧裸 key 并迁到新 key（字符串/JSON 两种）；
  - `get/set/getString/setString/remove/clearNamespace/sweepExpired`；
  - storage 读写/配额异常 fail-safe（读取 fallback、写入 false），损坏 envelope 自清理；
  - 依赖注入 `StorageLike`，单测可注入内存实现，不依赖 window。
- 单测 `app/tests/utils/storageService.test.ts`：**5 pass / 0 fail**（26 expects），覆盖命名空间隔离、TTL、legacy 迁移、清理范围、损坏/异常 fail-safe。

## 4. 仍未完成（本 issue 保持开启）

- **迁移直接调用**：38 个文件仍直接调用 localStorage/sessionStorage（已登记冻结），后续按 owner/批次迁入统一 `StorageService`（先 auth/media cache/chat draft，再 UI 偏好）；迁移时用 `legacyKey` 保留旧数据并同步更新 registry。
- **TTL/清理接线**：部分 user-content/缓存键（如 office chat、batch analysis、task history、notes recent）已有上限或清空入口，但尚未统一调用 `sweepExpired()` 与统一 TTL；需补清理/过期测试。
- 本 issue 关闭前须完成上述迁移并保持本 registry 同步（新增/变更仍走登记）。
