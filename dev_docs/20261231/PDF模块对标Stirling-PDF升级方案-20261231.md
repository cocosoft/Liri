# PDF 模块对标 Stirling-PDF 升级方案（2026-12-31）

> **性质**：只读对标分析 + 升级方案落盘（本轮不改业务代码）。
> **基线**：代码核对起点 `5a5195e6b`（2026-12-31）；落盘时 `HEAD 4e68a4a1b`（区间仅包含一项 docs/spec 验收记录提交，无业务代码变化；工作区仅有无关 `.screenshots/`）。
> **参考快照**：`E:\PY\Documents\CODES\REF\BA_REF\Stirling-PDF-main\Stirling-PDF-main`（外部参考，仅参考功能范围、交互组织与分层，不复制其代码、品牌或资源）。
> **最新架构约束**：office 已拆分为 `@openliri/office-doc` / `@openliri/office-mail` / `@openliri/office-calendar`；本方案只以当前拆分后的 app 模块、tool/office/media、infra 与 client 代码为准，不向旧的 `@openliri/office` 单体或超长 `officeHandlers.ts` 继续堆叠 PDF 逻辑。

---

## 0. 结论摘要

1. **Liri 不是从零做 PDF。** 当前已有可复用的 PDF 底座：`pdf-lib` 矢量页操作（`pdfPageOperations.ts`）、`pdfjs-dist` 文本/目录/预览（`PdfTextLayer.ts`、`PdfPreview.tsx`）、页面渲染（`PdfPageExtractor.ts` / `renderService.ts`）、PDF↔Office 转换（`pdfToOffice.ts` / `FileConvertTool.ts`）、文本/OCR/视觉抽取（`PdfExtractTool.ts`）、Office 打印/导出 PDF（`officeExportService.ts`）以及 PDF 生成（`PDFTool.ts`）。
2. **主要缺口不是单个算法，而是“PDF 能力域”缺失。** 当前 PDF 代码分散在 `packages/infra/src/media/**`、`packages/tool-office/**`、`packages/tool-media/**`、`app/src/modules/doc/**` 与 `client/src/components/ChatArea/PdfPreview.tsx`；没有 `office-pdf` 领域包、没有 `/v1/pdf/*` API、没有 PDF 工具箱页面、没有统一的任务/进度/能力探测/错误模型。
3. **Stirling-PDF 有 57 个功能工具（另有 4 个文档/开发链接），Liri 当前可直接覆盖约 12 项、部分覆盖约 7 项，其余需按阶段补齐。** 参考仓库的 `useTranslatedToolRegistry.tsx` 按工具列出分类、可用性、endpoints、最大文件数与自动化配置；后端还有任务/作业与工具配置组织。对标重点应是**工具化工作台 + 统一操作 API + 异步任务/能力探测**，而不是把 57 个入口一次性堆到模型工具面。
4. **建议新建 `@openliri/office-pdf` 领域包**（app 层，依赖 infra/kernel/service，不依赖 app/entry/ui），按“注册表 + 操作服务 + 端口注入 + 错误/任务模型”组织；`tool-office` 里的 `PDFTool` 保留为兼容薄适配器；**不复用旧 `@openliri/office` 新增代码**。低层 `infra/media/pdf` 与 `pdfPageOperations` 保留为可被 `office-doc`/`office-pdf` 共同调用的原语（因为 `officeExportService` 已依赖页切片/矢量页操作，不能把底层反向搬进上层包）。
5. **推荐推进顺序**：
   - **Phase 0（底座）**：`office-pdf` 包、capability/error/job/ports、`/v1/pdf/*` 路由与 handler、`/office/pdf` 页面壳、现有能力接入（不改变既有 `pdf` 工具契约）。
   - **Phase 1（P0，页面/组织/基础编辑）**：把现有 merge/split/extract/remove/rotate/reorder/crop/watermark/page_numbers/metadata 做成 UI/API 全链路；补可视化页面整理、缩放/版式、叠加、去空白页、自动旋转、压缩、图片提取。
   - **Phase 2（P1，转换/OCR/检查/自动化）**：扩展现有 `file_convert` 与渲染/OCR 底座，补 PDF↔图片/HTML/Markdown/Office/PDF-A、可搜索 PDF OCR、信息/JS/目录/附件、对比、命名分类、自动化流水线。
   - **Phase 3（P2，安全/签名/表单/脱敏/无障碍）**：密码/权限/清理/修复/扁平化、表单、绘制/文字/图片签名、证书签名/验签/时间戳、真脱敏、无障碍检查、PDF 文本编辑与批注等实验性能力。
6. **安全与边界先于功能数量**：本地优先（OCR 默认本地、云端视觉/分类必须显式开关与审批）、路径白名单、输出不静默覆盖、真实脱敏不得用“叠加黑框”冒充、sidecar 全部能力探测且失败如实说明、任务可取消/可观测，新增 AI 工具分组并纳入风险分级与披露预算测量。

---

## 1. 依据、范围与约束

### 1.1 Stirling-PDF 参考范围

从参考快照的 `frontend/src/editor/core/data/useTranslatedToolRegistry.tsx` 逐项提取，工具目录共 **61 个条目**：其中 4 个是外部文档/开发链接（`devApi`、`devFolderScanning`、`devSsoGuide`、`devAirgapped`），**57 个是实际功能或工作台能力**。其工具元数据包含：

- 分类（Recommended / Standard / Advanced）、子类（General / Signing / Document Security / Verification / Document Review / Page Formatting / Extraction / Removal / Automation / Advanced Formatting / Developer Tools / AI）；
- `maxFiles`、支持格式、`endpoints`、`supportsAutomate`、自动化设置组件 `operationConfig`；
- 不可用提示（如缺少 AI 表单检测模型时的 `unavailableMessage`）；
- 工作台模式：文件编辑器、查看器/批注、页面编辑器（`pageEditor`）等；
- 后端按 Controller / Operation / 任务模型拆分（参考仓库可见 `JobController.java`、各工具 Controller 及 `engine/src/stirling/services` 等）。

### 1.2 Liri 最新代码边界（核对基准）

| 边界 | 最新代码事实 | 对本方案的含义 |
|---|---|---|
| 领域包拆分 | `packages/office-doc`、`packages/office-mail`、`packages/office-calendar` 已承载办公子域；`packages/office` 仍有旧兼容出口 | **新 PDF 领域包 `packages/office-pdf`**；不要往旧 `@openliri/office` 加实现 |
| app 装配 | `app/src/modules/doc`（`DocModule.ts`、`docLifecyclePorts.ts`、`api/office*Handlers.ts`）、`app/src/modules/mail/MailModule.ts`、`app/src/modules/calendar/CalendarModule.ts` | 新增 `app/src/modules/pdf` 装配面；HTTP 路由经 `app/src/entrypoints/officeRouteFacades.ts` 分发 |
| office HTTP 现状 | `app/src/modules/doc/api/officeHandlers.ts` 约 1954 行，另有 `officeDocumentHandlers.ts`（664 行）、`officeMailCalendarHandlers.ts`（495 行）、`officeCoreHelpers.ts`（247 行）的切片 | **禁止继续把 PDF handler 写进 `officeHandlers.ts`**；新文件独立且保持 ≤ 规则上限（R04-001：单文件 ≤ 2000 行，新文件建议 ≤ 800 行） |
| 能力包/工具 | `app/src/tools/packs/officePacks.ts` 的 `OFFICE_DOC_PACK` 已含 wire 工具 `pdf`，sidecars 为 `officecli` / `libreoffice`；`PDFTool` 在 `packages/tool-office`，`PdfExtractTool`/`DocumentRenderTool` 在 `packages/tool-media` | 保留 `pdf`、`media_pdf_extract`、`document_render`、`file_convert` 既有 wire 名和兼容语义；新增能力按组接入并同步 pack/治理/披露预算 |
| 构建裁剪 | app/package 中 `DROP_OFFICE` / `DROP_MEDIA` 特性裁剪存在（见 `app/src/tools/packs/officePacks.ts`、`app/package.json` 构建脚本） | 新 PDF 领域与路由必须走 `DROP_OFFICE` 保护与动态 import，不进入默认 core 静态图 |
| 前端 | 路由在 `client/src/routes/index.tsx`（`/office`、`/office/doc`、`/office/mail`、`/office/calendar`）；预览复用 `client/src/components/ChatArea/PdfPreview.tsx`、`FilePreviewContent.tsx` 与 `client/src/components/views/office/CenterPanel.tsx` | 新增 `/office/pdf` 子页面；复用 PdfPreview 与 `/api/file/stream`，不新建第二套 PDF 渲染器 |
| 规则 | `AGENTS.md`、`.trae/rules/`：CS01 复用归一化、CS02 禁止字符串匹配状态、CS04 生产无 Mock、R01 基础设施复用、R03 模块边界、R04-001 文件行数、R08 后台任务持久化、TE 规范 | 方案所有阶段按这些规则实现与验收；测试可注入 fake port，生产代码不能写假数据 |

---

## 2. Stirling-PDF 功能全景（参考清单）

按功能域归并（共 57 项；名称以参考 registry 为准，跨类项只列一次）：

| 功能域 | Stirling-PDF 工具（数量） | 关键能力 |
|---|---|---|
| 基础工作台/推荐 | PDF Text Editor、PDF Multi Tool、Read、Annotate（4） | 文本/图片分组编辑与重建；多工具组合；查看/高亮/批注 |
| 页面组织 | Merge、Split、Extract Pages、Remove Pages、Reorganize Pages、Rotate、Auto Rotate、Crop、Adjust Page Size/Scale、Add Page Numbers、Multi-Page Layout、Booklet Imposition、PDF to Single Large Page、Overlay PDFs、Remove Blank Pages（15） | 合并/拆分/抽页/删页/拖拽重排；旋转/裁剪/缩放；N-up/小册子/单大页；叠印；去空白；页码 |
| 内容/注释 | Add Watermark、Add Stamp、Add Text、Add Image、Change Metadata、Edit Table of Contents、Add Attachments、Create Portfolio、Extract Images、Remove Annotations、Remove Images（11） | 文字/图片水印与戳；任意位置文字/图片；元数据；书签/TOC；附件与作品集；图片提取/删除；批注清理 |
| 转换/OCR | Convert、OCR、Prepare for Archive (PDF/A)、Compress（4） | PDF↔Office/图片/HTML/Markdown/EPUB/CBZ/CBR/SVG/URL 等；本地 OCR；PDF/A；压缩 |
| 安全检查/验证 | Get All Info on PDF、Show JavaScript、Check Accessibility、Compare、Classify、Auto Rename（6） | 元数据/字体/结构/书签/附件信息；JS 提取展示；无障碍检查；双文档差异；内容分类与自动命名 |
| 安全/权限/修复 | Add Password、Change Permissions、Remove Password（参考后端/目录支持）、Sanitize、Flatten、Unlock PDF Forms、Form Editor、Auto Form Detection、Redact、Repair（10） | 加解密/权限；危险内容清理；表单扁平化/解锁/填写/检测；真脱敏；损坏修复 |
| 签名 | Sign、Sign with Certificate、Validate PDF Signature、Timestamp PDF、Remove Certificate Signature（5） | 绘制/文字/图片签名；证书签名；验签；RFC 3161 时间戳；去证书签名 |
| 自动化 | Automate、Auto Form Detection（与安全域交叉，仅计一次） | 多步骤流水线；批量/重复任务 |
| 链接/文档项（不计入 57） | API、Automated Folder Scanning、SSO Guide、Air-gapped Setup（4） | 非 PDF 处理功能，不作为本方案范围 |

**值得借鉴的组织方式**：

1. **工具目录驱动**：每个工具声明 id、分类、输入文件数/格式、选项、可用性；UI 自动按目录生成入口，模型/API 按能力调用。
2. **工作台而非单页表单**：页面整理/阅读/批注是长期工作区，普通工具是“选文件→配参数→执行→结果”的任务流。
3. **能力不可用要如实展示**：缺少引擎/模型时给出原因，不静默失败。
4. **异步任务/进度**：大文件/OCR/压缩等需要进度、取消与结果回收。
5. **自动化流水线**：将可重复的步骤组合成 preset，而不是每项只做一次性页面。

---

## 3. Liri 最新 PDF 现状盘点

### 3.1 已有资产与可复用边界

| 资产 | 最新路径 | 当前能力 | 本方案用法 |
|---|---|---|---|
| 矢量页操作原语 | [`packages/infra/src/media/doc/pdfPageOperations.ts`](../../packages/infra/src/media/doc/pdfPageOperations.ts)（802 行） | `getPdfPageCount`、抽页/切片、合并、旋转、重排、删页、水印、页码、元数据读写、裁剪、插空白页/插页、拆分；结构化 `PdfPageOperationError`；字体 fallback | 作为 `office-pdf` 的底层页面/编辑原语继续复用；补充新操作优先落此原语层，避免上层重复实现 |
| PDF 文本/结构 | [`packages/infra/src/media/pdf/PdfTextLayer.ts`](../../packages/infra/src/media/pdf/PdfTextLayer.ts)、[`PdfDocumentExtractor.ts`](../../packages/infra/src/media/doc/PdfDocumentExtractor.ts) | pdfjs 统一加载入口、cMap、blocks/tables/bbox、页文本抽取 | 信息、对比、表单/目录、PDF→Office、OCR 定位共用 |
| 页面渲染 | [`PdfPageExtractor.ts`](../../packages/infra/src/media/pdf/PdfPageExtractor.ts)、[`renderService.ts`](../../packages/infra/src/media/doc/renderService.ts) | `pdftoppm` 优先，pdfjs + `@napi-rs/canvas` 回退；渲染队列/就绪探测/空白页检测 | 缩略图、OCR、对比、PDF→图片、去空白页、渲染型脱敏 |
| PDF 工具（AI） | [`packages/tool-office/src/tool-office/PDFTool.ts`](../../packages/tool-office/src/tool-office/PDFTool.ts)（1768 行） | `generate` + 12 个 organise 动作：merge/split/extract_pages/rotate/reorder/delete_pages/watermark/page_numbers/set_metadata/crop/insert_blank_page/insert_pages；`extract`/`info` fail-closed | 保留 `pdf` 兼容入口；实现迁到 `office-pdf` 后本文件变薄适配器，不改变 action/输出契约 |
| PDF 转换 | [`pdfToOffice.ts`](../../packages/tool-office/src/tool-office/pdfToOffice.ts)、[`FileConvertTool.ts`](../../packages/tool-office/src/tool-office/FileConvertTool.ts)、[`PdfConverter.ts`](../../packages/tool-office/src/tool-office/converter/converters/PdfConverter.ts) | PDF→Markdown/docx/xlsx/pptx；Office/Markdown/HTML/txt→PDF（OfficeCLI/LibreOffice）；xlsx 重算 | 继续作为转换底座；新转换矩阵扩展在 `office-pdf` 操作层与现有 converter 协同，避免第二套文件类型识别 |
| 文本/OCR/视觉抽取 | [`packages/tool-media/src/tool-media/PdfExtractTool.ts`](../../packages/tool-media/src/tool-media/PdfExtractTool.ts)（928 行） | `media_pdf_extract`：auto/text/ocr/vision/render；本地 EasyOCR + 可选云端视觉；页范围/字符预算 | 保持 wire 名；新增“可搜索 PDF OCR”复用同一 OCR worker 与渲染层，不重写 OCR |
| 文档渲染 | [`DocumentRenderTool.ts`](../../packages/tool-media/src/tool-media/DocumentRenderTool.ts)（461 行） | PDF/Office 页面→图片（max 20 页/次，DPI/格式/附件上下文） | 复用渲染/图片产物；页面缩略图可走客户端 pdfjs，服务端任务走 renderService |
| Office 导出/打印 | [`officeExportService.ts`](../../packages/infra/src/media/doc/officeExportService.ts)、`app/src/modules/doc/api/officeHandlers.ts` 的 `handleDocExport` / `handleDocPrint` | Office→PDF/PNG 等；页范围切片复用 `pdfPageOperations` | 保留现有打印/导出端点；PDF 工具箱不重复造导出 |
| PDF 前端预览 | [`PdfPreview.tsx`](../../client/src/components/ChatArea/PdfPreview.tsx)（1130 行）、[`pdfSearch.ts`](../../client/src/components/ChatArea/pdfSearch.ts)、[`pdfOutline.ts`](../../client/src/components/ChatArea/pdfOutline.ts) | pdfjs 逐页 canvas、文本层、全文搜索/高亮、大纲、页码跳转、缩放锚点、懒渲染、错误重试；已修复 Vite worker 加载 | 作为 `/office/pdf` 的预览/页面选择基础；抽取共享 hook/页面组件，避免第二套渲染 |
| Office 前端入口 | [`OfficeDocPage.tsx`](../../client/src/components/views/office/OfficeDocPage.tsx)、[`LeftPanel.tsx`](../../client/src/components/views/office/LeftPanel.tsx)、[`CenterPanel.tsx`](../../client/src/components/views/office/CenterPanel.tsx) | 文件列表、上传/下载/预览、Office 三件套、打印视图 | `/office/pdf` 作为办公子页面入口；复用文件选择/预览/文件流与主题/i18n |
| 工具装配 | [`officePacks.ts`](../../app/src/tools/packs/officePacks.ts)、`builtinToolRegistry.ts`、`ToolManagerUtils.ts`、`toolCategories.ts` | `OFFICE_DOC_PACK` 含 `pdf`；按 pack 懒加载；风险/治理登记 | 新 PDF 工具在同一 pack 内扩展并接受披露预算/风险一致性门禁 |

### 3.2 当前能力缺口（对照 §2）

| 类别 | 已具备 | 缺失/不足 |
|---|---|---|
| 页面 | merge/split/extract/remove/rotate/crop/insert blank/insert pages（仅 AI 工具；UI 无入口） | 可视化重排/复制/拖拽页面；去空白页；自动旋转；缩放/版式/小册子/单页合并；叠印；压缩；图片提取/删除；批量任务 |
| 编辑/注释 | 文字水印、页码、元数据（仅工具） | 图片水印/盖戳、文字/图片任意位置叠加、书签/TOC 编辑、附件/作品集、批注/删除批注、PDF 文本编辑 |
| 转换/OCR | PDF↔Office/Markdown、Office/MD→PDF、文本/OCR/视觉抽取 | 图片/HTML/网址/EPUB/CBZ/CBR/SVG 转换、PDF→图片、PDF/A、可搜索 PDF OCR、批量转换与任务进度 |
| 安全/签名/表单 | 无完整 PDF 安全能力（仅文件访问校验） | 加/解密、权限、清理、扁平化、修复、表单填写/检测/解锁、绘制/证书签名、验签、时间戳、真脱敏、PDF 文本编辑 |
| 检查/协作 | 预览/搜索/大纲/渲染 | 信息全景、JS 提取展示、双文档对比、自动分类/重命名、无障碍检查、自动化流水线 |
| 平台化 | AI `pdf` 单工具部分动作 | `/v1/pdf/*` API、统一 job/进度/取消/持久化、能力探测、失败分类、UI 工具箱、审计/历史接入、风险分组 |

---

## 4. 目标、非目标与反目标

### 4.1 目标

1. 建立可扩展的 **PDF 能力域**：新包、类型/错误/端口、能力注册表、操作服务、任务模型与 API。
2. 把现有 PDF 能力从“只有 AI 工具/零散底层”升级为 **UI + HTTP + AI 工具** 三条一致入口；同一操作只有一个实现源（CS01）。
3. 对标 Stirling-PDF 的 57 项功能，按用户价值/实现风险分阶段交付，优先补齐页面组织、压缩、转换、OCR、检查类；安全/签名/脱敏/表单按依赖成熟度推进。
4. 保持本地优先、默认可控、可回放：不引入默认云端上传、不引入未审批破坏性操作、不伪造成功/安全保证。
5. 复用现有 `pdf-lib`/`pdfjs`/`sharp`/poppler/LibreOffice/EasyOCR 资产与 office 拆分后的包边界，不再造第二套 PDF 解析/渲染/转换框架。

### 4.2 非目标（明确不做或推迟）

| 非目标 | 理由 |
|---|---|
| 不在本轮实现对 Stirling-PDF 100% 等价覆盖 | 57 项里包含证书签名、表单 AI 检测、PDF/UA 全量重标、文本流编辑等高风险能力；先建底座再按阶段补齐 |
| 不复制 Stirling-PDF 源码/资源/品牌 | 参考目录仅用于功能盘点与交互借鉴；实现使用 Liri 技术栈与自有 UI/i18n |
| 不新建通用工作流/任务/文件存储引擎 | 复用现有 `workflow`/任务事件/SSE/输出目录/路径校验/Office 历史审计；PDF 只定义自己的端口 |
| 不把 57 个工具全部暴露给模型 | 模型工具面有披露预算与审批成本；UI 完整、AI 按域分组并测量后再扩 |
| 不接入企业 SSO、文件夹自动扫描、付费/专有工具 | Stirling README 明确 open-core；这些不是本地 PDF 工具箱的优先能力 |
| 不改 `pdf` / `media_pdf_extract` / `document_render` / `file_convert` 既有 wire 契约 | 已有技能、测试、模型提示与审批按这些名字工作；新增能力应兼容扩展 |
| 不用“叠加黑框/遮盖矩形”冒充脱敏 | 真正脱敏必须移除或不可恢复地替换底层内容；未实现真脱敏前不提供“安全脱敏”承诺 |
| 不在旧 `packages/office` 和 `officeHandlers.ts` 上继续堆 PDF 逻辑 | 最新架构已拆分；避免回退为单体与跨层依赖 |

### 4.3 反目标（出现即视为失败）

- 为凑功能数量把未验证的 sidecar/library 包装成默认可用的“成功”能力；
- 新增 PDF 操作默认覆盖源文件且无历史备份；
- OCR/分类/视觉分析默认把本地 PDF 页面发到云端；
- 前端/接口/工具各自实现一套范围解析、错误码或页面渲染逻辑；
- 长任务只存在内存、刷新/重启后丢失或不可取消；
- 生产代码写 Mock 数据、假成功回执或静默降级为空文件。

---

## 5. 目标架构

### 5.1 分层与包职责

```text
┌──────────────────────────── Client / UI ────────────────────────────┐
│ /office/pdf (OfficePdfPage 工具箱)                                  │
│   ├─ PdfToolCatalog（按分类/可用性展示工具）                        │
│   ├─ 文件选择/上传（复用 Office 文件列表、上传、/api/file/stream）    │
│   ├─ PdfPreview（复用 ChatArea/PdfPreview，扩展页面选择/缩略图/批注）│
│   ├─ ToolOptionsPanel（表单/参数/风险提示/结果）                    │
│   └─ PdfJobPanel（进度/取消/历史/下载/打开）                        │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ httpClient（鉴权 Blob/JSON）
┌──────────────────────────────▼──────── app 装配层 ───────────────────┐
│ app/src/entrypoints/officeRouteFacades.ts                            │
│   └─ dispatchOfficePdfRoutes()  ──lazy import──▶ app/src/modules/pdf  │
│        ├─ index.ts / api/pdfHandlers.ts（只做 HTTP、校验、错误映射）  │
│        ├─ pdfPorts.ts（job store / audit / OCR / renderer 注入）      │
│        └─ PdfModule.ts（如需要生命周期/状态/能力刷新）                │
│ app/src/tools/packs/officePacks.ts：wire tools / pack 依赖 / sidecar  │
│ app/src/tools/**：工具注册、风险分级、披露预算、schema 门禁           │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ 仅通过公共出口
┌──────────────────────────────▼──────── 领域层 ───────────────────────┐
│ packages/office-pdf（新建，app 层领域包）                             │
│   types.ts / PdfError.ts / capabilities.ts / registry.ts / ports.ts  │
│   api/pdfApiService.ts（供 app handler / tool adapter 调用的统一服务）│
│   operations/                                                        │
│     pages/      页面组织、版式、叠加、空白页、自动旋转、压缩            │
│     annotate/   水印/戳/页码/元数据/书签/文字图片/批注/表单            │
│     security/   密码/权限/清理/扁平化/修复/脱敏/签名/验证              │
│     convert/    转换矩阵、OCR 可搜索 PDF、PDF/A、图片导出              │
│     inspect/    信息/JS/目录/附件/对比/分类/无障碍                      │
│     pipeline/   步骤编排与预设（复用 workflow 引擎）                    │
│   adapters/     可选 sidecar（qpdf/gs/pdfimages 等）能力探测与执行      │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ 复用
┌──────────────────────────────▼──────── 基础 / 工具层 ─────────────────┐
│ packages/infra/src/media/pdf/**  （pdfjs 唯一运行时、文本/渲染/选择）   │
│ packages/infra/src/media/doc/pdfPageOperations.ts（pdf-lib 矢量页原语）│
│ packages/infra/src/media/doc/renderService.ts（渲染队列/空白检测/探测）│
│ packages/tool-office/PDFTool.ts（保留 `pdf` 薄适配器）                 │
│ packages/tool-media/PdfExtractTool.ts / DocumentRenderTool.ts（保留）  │
│ packages/tool-office/FileConvertTool.ts / converter（保留/扩展）       │
└──────────────────────────────────────────────────────────────────────┘
```

### 5.2 关键设计决策

1. **新包 `packages/office-pdf`，不是继续塞 `office-doc` 或旧 `office`**：
   - `office-doc` 聚焦 Office 文档生命周期/模板/OfficeCLI 编辑；PDF 是独立能力域，工具数量多且安全/转换/签名风险不同。
   - 与最新拆分保持同构：`office-pdf` 使用 `src/office-pdf/index.ts` + 子路径 exports（`@openliri/office-pdf/*`），app 通过 `app/tsconfig.json` 与 `scripts/lint-architecture.ts` 的包根白名单接入；依赖方向只允许 `app/tool-office -> office-pdf -> infra/kernel/service`，禁止反向依赖 app/entry/ui。
2. **底层原语留 infra，不在领域包重写**：
   - `pdfPageOperations.ts` 已被 `officeExportService.ts` 使用；`PdfTextLayer` / `PdfPageExtractor` 被 knowledge/tool-media/tool-web/tool-office 多域复用。把它们保留在 infra 作为“可复用机制”，`office-pdf` 只做操作编排、参数校验、领域错误映射、任务/能力/审计。
   - 新页面操作（如去掉空白页、页面缩放/叠印、压缩前后处理）先评估能否扩展 `pdfPageOperations.ts`/`renderService.ts`；不为同一操作造两套 pdf-lib 代码。
3. **app handler 独立**：
   - 新增 `app/src/modules/pdf/`（`index.ts`、`api/pdfHandlers.ts`、必要时 `api/pdfCoreHelpers.ts`），由 `officeRouteFacades.ts` 的 `dispatchOfficePdfRoutes` 在各域分发前/并列分派；
   - 不修改 `officeHandlers.ts` 的既有逻辑，不把 PDF 路由继续塞进 1954 行文件；抽取公共 body 读取/响应 helper 要复用 `officeCoreHelpers.ts` 或下沉封装，避免复制。
4. **兼容面保持**：
   - `PDFTool.ts`（`pdf` 工具）保留现有 action 与输出 schema；内部委托 `@openliri/office-pdf`。`media_pdf_extract`/`document_render`/`file_convert` 的既有行为与权限不动；PDF 新能力以新分组工具/新 action 增量加入。
   - `@openliri/office` 旧包不新增导出；如需旧导入兼容只在构建验证通过后做 re-export。
5. **能力注册表单一事实源**：
   - `office-pdf/capabilities.ts` 定义操作元数据：`id`、分组、输入/输出、文件限制、是否需要写/破坏性/外部依赖、风险等级、可用性、依赖探测项；
   - UI 工具目录、HTTP `/v1/pdf/capabilities`、AI 工具描述/风险元数据都从同一注册表派生（避免三处各写一份）。
6. **任务模型**：
   - 操作服务返回统一 job；短操作可立即完成，长操作（OCR/压缩/大文件转换/批量）异步排队，提供进度/取消/结果；
   - 通过 `PdfJobStorePort` 持久化任务记录（app 注入，遵循 R08-001），进程重启后可恢复/标记中断，不能只做内存计数。

### 5.3 建议新增/修改文件清单（实施时按切片落地）

| 位置 | 动作 | 职责 |
|---|---|---|
| `packages/office-pdf/package.json`、`tsconfig.json` | 新建 | 包声明、exports、typecheck；依赖 `infra/kernel/service`，PDF 运行库通过 infra 既有依赖使用或按需声明 |
| `packages/office-pdf/src/office-pdf/index.ts` | 新建 | 公共出口（只导出稳定服务/类型；不导出 app 装配细节） |
| `.../PdfError.ts`、`types.ts`、`ports.ts` | 新建 | `PdfError extends AppError`；操作/job/能力/依赖类型；`PdfJobStorePort`、`PdfAuditPort`、`PdfOcrPort`、`PdfRenderPort` 等窄端口 |
| `.../capabilities.ts`、`registry.ts` | 新建 | 操作注册表、分组、风险/可用性/依赖描述 |
| `.../api/pdfApiService.ts` | 新建 | 唯一服务入口：参数校验、调用 infra/sidecar 操作、生成 job/结果、错误映射；供 HTTP 与工具 adapter 复用 |
| `.../operations/**` | 新建 | 按域拆分的操作编排（单文件建议 ≤ 800 行，避免再造 1700+ 行 PDFTool） |
| `.../adapters/**` | 新建 | 可选 sidecar 探测/执行（qpdf/ghostscript/pdfimages 等），统一超时/参数数组/错误解析 |
| `packages/infra/src/media/doc/pdfPageOperations.ts` | 扩展 | 仅放被复用的矢量页原语；与现有错误兼容，必要时导出新原语 |
| `packages/infra/src/media/pdf/*`、`renderService.ts` | 小改 | 复用/增补渲染、文本、空白页、尺寸等共享能力；避免第二套 pdfjs |
| `packages/tool-office/src/tool-office/PDFTool.ts` 及新分组 adapter | 修改/新增 | 保留 `pdf` 兼容；新增 `pdf_pages`/`pdf_edit`/`pdf_security`/`pdf_inspect` 等薄适配器；schema/风险/输出契约 |
| `app/src/modules/pdf/index.ts`、`api/pdfHandlers.ts`、`pdfPorts.ts` | 新建 | app 层 handler/端口装配；动态 import `@openliri/office-pdf`；状态/能力/路由支持 |
| `app/src/entrypoints/officeRouteFacades.ts` | 修改 | 增加 `dispatchOfficePdfRoutes`，保持惰性加载与 doc/mail/calendar 顺序兼容 |
| `app/tsconfig.json`、`scripts/lint-architecture.ts` | 修改 | 新包路径别名与包根白名单；同步架构门禁 |
| `app/src/tools/packs/officePacks.ts`、`builtinToolRegistry.ts`、`ToolManagerUtils.ts`、`toolCategories.ts`、治理测试 | 修改 | 新工具接入 pack、工厂键、分类/风险/权限元数据与披露预算 |
| `client/src/routes/index.tsx` | 修改 | 新增 `/office/pdf` 路由（懒加载页面） |
| `client/src/components/views/office/pdf/**` | 新建 | `OfficePdfPage`、工具目录、参数面板、任务/结果面板、页面整理工作区 |
| `client/src/components/ChatArea/PdfPreview.tsx` 及新 hook | 小改/抽取 | 复用页面渲染；支持页面选择/缩略图/批注层时抽取共享逻辑，不破坏现有预览 |
| `client/src/services/pdfService.ts`、`endpoints.ts`、`types/office.ts` | 新建/修改 | `/v1/pdf/*` 客户端封装与类型；复用 `httpClient`/错误处理 |
| `client/src/components/views/office/OfficeDocPage.tsx`、`LeftPanel.tsx`（或办公子导航） | 修改 | 增加 PDF 工具箱入口与选中 PDF 的快捷入口 |
| `client/src/i18n/locales/{zh,en}/workspace-office.ts` | 修改 | 新页面/工具/错误文案；跑 `i18n:check` 保持 100% 覆盖 |
| `app/tests/pdf/**`、`client/src/**/__tests__/**` | 新建/扩展 | 单元/契约/集成/UI 测试；fixture PDF 由 pdf-lib 生成或固定在测试数据目录 |

---

## 6. 功能升级矩阵（Stirling-PDF → Liri）

> 阶段标记：`0` 底座/兼容；`1A` 现有能力 UI/API 化；`1B` 页面组织增强；`2A` 转换/OCR/检查；`2B` 自动化/批量/进阶转换；`3A` 安全基础；`3B` 签名/表单/真脱敏/无障碍/实验性编辑。
> “复用”指落到现有 infra/office 资产，不重复实现。

| 类别 | Stirling-PDF 工具 | 当前 Liri | 目标操作/入口 | 阶段 | 实现策略 / 主要依赖 |
|---|---|---|---|---|---|
| 基础 | Merge | `pdf` 工具 merge | `pdf.merge` / `/v1/pdf/jobs` op=`merge` | 1A | 复用 `mergePdfBuffers`；UI 多文件排序与结果预览 |
| 基础 | Split | `pdf` 工具 split | `split` | 1A | 复用 `splitPdfPagesBuffer`；支持按份数/页范围（与现有 split_ranges 对齐） |
| 基础 | Extract Pages | `pdf` 工具 extract_pages | `extract_pages` | 1A | 复用 `slicePdfPagesBuffer` / `parsePdfPageSelection` |
| 基础 | Remove Pages | `pdf` 工具 delete_pages | `remove_pages` | 1A | 复用 `deletePdfPagesBuffer`；禁止删光全部页 |
| 页面 | Reorganize Pages | 仅有 reorder 动作，无 UI | `reorganize` + 页面整理工作台 | 1B | 缩略图客户端 pdfjs 渲染；保存时调用 `reorderPdfPagesBuffer`（重排/复制/删除一次提交） |
| 页面 | Rotate | `pdf` 工具 rotate | `rotate` | 1A | 复用 `rotatePdfPagesBuffer`；支持页范围/全页 |
| 页面 | Auto Rotate | 无 | `auto_rotate` | 1B | pdfjs 页面方向 + 文本行角度启发式/渲染检测；无法判断的页显式保留不猜 |
| 页面 | Crop | `pdf` 工具 crop | `crop` | 1A | 复用 `cropPdfPagesBuffer`；UI 可输入边距/可视化预览（后续） |
| 页面 | Adjust Page Size/Scale | 无 | `scale_pages` | 1B | pdf-lib 页面缩放/旋转/尺寸变换；保持内容可选中；不栅格化默认 |
| 页面 | Add Page Numbers | `pdf` 工具 page_numbers | `page_numbers` | 1A | 复用 `addPdfPageNumbersBuffer`；支持格式/位置/起始号/字体 |
| 页面 | Multi-Page Layout | 无 | `n_up_layout` | 1B | pdf-lib 矢量复制 + `drawPage`/变换；支持 2x2、行列与间距 |
| 页面 | Booklet Imposition | 无 | `booklet_imposition` | 1B | 实现拼版排序（打印用）；页数为奇数补空白策略需显式选项 |
| 页面 | PDF to Single Large Page | 无 | `single_large_page` | 1B | pdf-lib 合并页面到大地图（保持矢量）或明确标注栅格化选项 |
| 页面 | Overlay PDFs | 无 | `overlay_pdfs` | 1B | pdf-lib 叠加矢量页；顺序/透明度/仅指定页 |
| 页面 | Remove Blank Pages | 无 | `remove_blank_pages` | 1B | 复用 `renderService.detectBlankRenderedImage` 低 DPI 检测；保留阈值/手动确认，避免误删 |
| 页面 | Insert Blank/Insert Pages | `pdf` 工具有 insert_blank_page/insert_pages | `insert_blank` / `insert_pages` | 1A | 现有动作纳入 UI/API；保留 after_page 语义 |
| 页面 | Compress | 无 | `compress` | 1B | 先探测 qpdf/ghostscript sidecar；无 sidecar 时可选 pdf-lib 重写（仅有限收益）并如实标注；不伪造压缩率 |
| 页面 | Extract Images | 无 | `extract_images` | 1B | `pdfimages`（poppler）优先，pdfjs image operator 回退；输出 zip/目录；复用图片产物路径守卫 |
| 页面 | Remove Images | 无 | `remove_images` | 3B（或 2B） | 需内容流处理能力；优先 sidecar（qpdf/PDFBox/MuPDF）或明确栅格化重建，不能只盖白块 |
| 编辑 | Add Watermark | `pdf` 工具 text watermark | `watermark` | 1A + 2B | 现有文本水印先接 UI；补图片水印/平铺/角度/颜色/字体为 2B |
| 编辑 | Add Stamp | 无 | `add_stamp` | 2B | 复用 pdf-lib 叠加文字/图片；位置预设（角/中心）、旋转/透明度 |
| 编辑 | Add Text | 无 | `add_text` | 2B | 复用 pdf-lib 文本绘制；字体探测/中文嵌入复用 `loadOverlayFont` 逻辑 |
| 编辑 | Add Image | 无 | `add_image` | 2B | pdf-lib 嵌入图片（sharp 预处理），支持页面坐标/尺寸/透明 |
| 编辑 | Change Metadata | `pdf` 工具 set_metadata | `metadata` | 1A | 复用 `getPdfMetadata`/`updatePdfMetadataBuffer`；支持清空字段语义 |
| 编辑 | Edit Table of Contents | 仅有预览 outline | `edit_toc` | 2A | pdfjs 读取 outline；写入书签/目录需 pdf-lib 或 sidecar；无写入能力时先只读展示 + 导出清单 |
| 编辑 | Add Attachments / Create Portfolio | 无 | `attachments` / `portfolio` | 2A/3B | pdf-lib 附件 API（嵌入文件）；Portfolio 为组合包，可先提供附件管理 MVP |
| 编辑 | Remove Annotations | 无 | `remove_annotations` | 3A | pdf-lib/内容流/sidecar 清理；区分批注与 AcroForm 字段，避免误删表单 |
| 编辑 | Add Annotations / Read / Annotate | `PdfPreview` 预览/搜索/文本层 | `read`/`annotate` 工作台 | 2B/3B | 扩展 PdfPreview 叠加选择/高亮/批注层；保存为新 PDF 或注释清单；不破坏原始文件 |
| 编辑 | PDF Text Editor | 无 | `text_edit`（实验） | 3B | 高复杂/高风险：需文本位置分组 + 内容流重建或 sidecar；不作为 P0/P1 承诺，先 PoC 再决定 |
| 编辑 | PDF Multi Tool | 无 | `multi_tool` 工作台 | 1B/2B | 同页编辑器内的操作队列/预设，最终串成一次 job 或流水线；不复制底层操作 |
| 转换 | Convert | `FileConvertTool`（PDF↔Office/MD、Office/MD→PDF 部分） | `convert` | 2A/2B | 复用现有 converter/OfficeCLI/LibreOffice；补图片、HTML、Markdown、TXT、PDF→图片、PDF/A、EPUB/CBZ/CBR/SVG/URL（按依赖探测）；统一能力矩阵 |
| 转换 | OCR | `media_pdf_extract` OCR 文本抽取；EasyOCR worker | `ocr`（搜索 PDF） | 2A | 复用 `PdfPageExtractor` + OCR port（WorkerGuard）；可选给渲染页叠加不可见文字层生成可搜索 PDF；本地默认，云端 opt-in |
| 转换 | Prepare for Archive (PDF/A) | 无 | `pdf_to_pdfa` | 2B | 依赖 Ghostscript/可选 sidecar；探测失败明确不可用；不宣称 PDF/A 合规除非校验通过 |
| 编辑 | Add Password / Change Permissions / Remove Password | 无 | `security.encrypt` / `permissions` / `decrypt` | 3A | 依赖 qpdf/加密库 sidecar；密码仅内存使用，不落日志/任务记录；输出另存；错误密码明确失败 |
| 安全 | Sanitize | 无 | `sanitize` | 3A | 移除 JS/附件/嵌入文件/元数据/批注等；复用 pdf-lib/sidecar；输出可读报告 |
| 安全 | Flatten | 无 | `flatten` | 3A | 扁平化表单/批注（pdf-lib/ghostscript/qpdf）；保持视觉外观，明确不可逆 |
| 安全 | Repair | 无 | `repair` | 3A | qpdf/ghostscript 修复；修复失败如实返回结构化错误，不产出空 PDF |
| 安全 | Redact | 无 | `redact` | 3B | **真脱敏**：内容流移除文本/图像区域（sidecar/内容流）或安全路径栅格化重建并移除原内容；禁止只画黑框；输出验证无残留文本 |
| 安全 | Unlock PDF Forms | 无 | `unlock_forms` | 3A/3B | pdf-lib 表单只读属性修改；仅对 AcroForm，不破坏签名/权限语义 |
| 表单 | Form Editor / Fill | 无 | `form_fill` / `form_edit` | 3B | pdf-lib 读取/填写/创建/删除字段；支持字段清单与校验；UI 表单面板 |
| 表单 | Auto Form Detection | 无 | `auto_form_detection` | 3B | 先用 AcroForm 结构检测；AI 视觉检测作为可选适配器（显式审批/云端开关），缺模型时如实不可用 |
| 签名 | Sign（绘制/文字/图片） | 无 | `sign` | 3B | 叠加签名图片/文字到指定页/位置；签名模板可存本地；先只支持视觉签名，不冒充数字证书签名 |
| 签名 | Sign with Certificate | 无 | `cert_sign` | 3B | PKCS#12/证书签名库或 sidecar；能力探测；密码不落盘；PoC 先验证签名有效性与跨阅读器兼容 |
| 签名 | Validate PDF Signature | 无 | `validate_signature` | 3B | 解析签名字段/证书链/时间戳，明确区分“密码学有效/未知信任/无效/已篡改”；不得只做表面检查 |
| 签名 | Timestamp PDF | 无 | `timestamp_pdf` | 3B | RFC 3161 TSA 客户端/sidecar；网络端点与证书可配置、失败如实；默认关闭 |
| 签名 | Remove Certificate Signature | 无 | `remove_cert_sign` | 3B | 仅移除签名层并保留内容；需确认不能作为“篡改验证”借口，输出警告/审计 |
| 检查 | Get All Info on PDF | 无（仅 pdf 生成/抽取） | `inspect` | 2A | pdfjs/pdf-lib 读取页数/尺寸/元数据/字体/加密/表单/附件/书签；输出只读报告 |
| 检查 | Show JavaScript | 无 | `show_js` | 2A | pdfjs/内容对象提取 JS 文本，仅展示不执行；与 Sanitize 移除能力分离 |
| 检查 | Compare | 无 | `compare` | 2A | 文本层 diff + 渲染像素 diff（renderService+sharp）；输出差异页/图/JSON 报告 |
| 检查 | Classify / Auto Rename | 无 | `classify` / `auto_rename` | 2B | 规则/关键词/元数据优先；AI 分类可选且需明确用户触发；自动重命名生成建议不静默覆盖 |
| 检查 | Check Accessibility | 无 | `check_accessibility` | 3B | 先做只读检查报告（标签/语言/替代文本/标题结构/表单标签）；PDF/UA 自动修复不作为早期承诺 |
| 自动化 | Automate | 无（仅有文档 workflow 基础设施） | `pipeline`/预设 | 2B | 复用现有 `WorkflowEngine`/`DocWorkflowProvider` 模式；定义 `PdfWorkflowProvider` 串接操作；保存预设、批量运行、可取消 |
| 自动化 | Auto Form Detection | 见表单 | 同 `auto_form_detection` | 3B | 同表单说明，不重复实现 |
| 工作台 | Read / Annotate | 预览只读 | `/office/pdf` 查看/批注模式 | 2B/3B | 复用 PdfPreview 文本层/搜索/大纲；批注保存/导出独立文件 |
| 工作台 | Multi Tool | 无 | `/office/pdf` 多步骤操作栏 | 1B/2B | 页面整理 + 参数面板组合；执行走统一 service/job |

---

## 7. 分阶段路线图与交付验收

### Phase 0：PDF 能力域底座（必须先行）

**目标**：不改现有用户行为的前提下，把 PDF 领域边界、路由、任务、能力和 UI 壳搭起来。

**工作项**

1. 新建 `packages/office-pdf`：`package.json`/`tsconfig.json`/`index.ts`/`types.ts`/`PdfError.ts`/`ports.ts`/`capabilities.ts`/`registry.ts`；
2. 新建 `app/src/modules/pdf`：`api/pdfHandlers.ts`（`/v1/pdf/capabilities`、`/v1/pdf/jobs` CRUD/取消/查询）、`pdfPorts.ts`、`index.ts`；在 `officeRouteFacades.ts` 接入 `dispatchOfficePdfRoutes`；按 `DROP_OFFICE` 动态 import；
3. 定义统一 `PdfJob`/`PdfOperation` 类型与持久化端口；接入现有 logger/audit/路径环境/错误出口（不新增独立日志/错误框架）；
4. 新建 `/office/pdf` 路由与页面壳：工具目录占位（只显示已接入能力）、文件选择/预览、任务面板；不先铺 57 个表单；
5. 把现有 13 个 `pdf` action 通过 `office-pdf` 统一服务包装，保持 `PDFTool` action/输出/风险语义不变；添加兼容回归测试；
6. 注册新包路径别名/架构白名单/测试基线；运行现有 PDF 相关测试、typecheck、lint:arch/lint:infra/lint:size。

**验收**

- `/v1/pdf/capabilities` 返回当前可用能力与依赖就绪状态；缺依赖明确 `unavailable`；
- 既有 `pdf`/`media_pdf_extract`/`document_render`/`file_convert` 回归全通过；
- 现有 `/v1/doc/export`、`/v1/doc/print`、`PdfPreview` 行为不变；
- `DROP_OFFICE` 构建不包含 `office-pdf` 静态依赖，default core 图不恶化。

### Phase 1A：现有能力全链路化（P0）

- 将 merge/split/extract/remove/rotate/crop/insert_blank/insert_pages/watermark(text)/page_numbers/metadata 接入 `/v1/pdf/jobs` 与 `/office/pdf` UI；
- 输出默认写新文件（`name-op-<timestamp>/suffix`），可选覆盖需显式开关并沿用 Office 历史备份/审计策略；
- 文件选择支持现有输出目录 PDF + 上传；结果可预览/下载/系统打开；错误展示后端结构化 message；
- 补齐 UI/API/工具一致性测试与 i18n。

### Phase 1B：页面组织增强（P0/P1 边界）

- 页面整理工作台（缩略图、拖拽重排/删除/复制/旋转）；一次提交生成新 PDF；
- 补 `scale_pages`、`overlay_pdfs`、`n_up_layout`、`booklet_imposition`、`single_large_page`、`remove_blank_pages`、`auto_rotate`、`compress`、`extract_images`；
- 页面范围和参数校验统一用 `PdfPageSelection`；每项有 fixture 与边界测试；
- 压缩/图片提取先做 sidecar 能力探测与失败降级；没有依赖时 UI 禁用并给出原因（不能伪装成功）。

### Phase 2A：信息、转换、OCR、对比（P1）

- `inspect`、`show_js`、`compare`（文本+渲染差异）、`edit_toc`（先读取/展示，写入按 pdf 能力落地）；
- 扩展现有 `file_convert`：图片/HTML/Markdown/TXT→PDF、PDF→图片、PDF↔Office 统一能力矩阵与批量任务；
- 可搜索 PDF OCR：复用 `PdfExtractTool` 的 OCR port/worker 与 `PdfPageExtractor`，按页进度/取消/字符/页数限制，本地默认；
- 接入 `PdfJob` 持久化/取消/清理；任务失败分类可观测。

### Phase 2B：编辑增强、自动化、批量与上下文（P1/P2）

- `add_stamp`/`add_text`/`add_image`/图片水印；`attachments`/`portfolio` MVP；
- `classify`/`auto_rename`（规则优先，AI 选项显式审批）；`read`/`annotate` 基础批注层；
- `automate`：复用 `WorkflowEngine` 的 `PdfWorkflowProvider`，支持预设操作链与批量运行；
- 对模型新增分组工具（见 §8）并完成披露预算/风险门禁。

### Phase 3A：安全基础与修复（P2）

- `security.encrypt/decrypt`、`permissions`、`sanitize`、`flatten`、`repair`、`unlock_forms`；
- 优先走能力探测的 sidecar（qpdf/ghostscript/等价适配）；密码绝不进日志/任务记录；输入/输出路径重新校验；
- 所有不可逆操作确认/审计，输出新文件。

### Phase 3B：签名、表单、真脱敏、无障碍、实验性编辑（P2/后续）

- `sign`（视觉签名）→ `cert_sign`/`validate_signature`/`timestamp_pdf`/`remove_cert_sign` 分小步验证，证书/时间戳能力独立开关；
- `form_fill`/`form_edit`/`auto_form_detection`（结构优先、AI 可选）；`redact` 真脱敏（先 PoC 验证无残留文本/图像，再开放 UI）；
- `check_accessibility` 只读报告；`pdfTextEditor`/高级批注作为实验性能力，未验证前在 UI 标注不可用/实验；
- `remove_images`/`remove_annotations` 等内容流操作在此阶段能力就绪后开放，不能用覆盖层冒充。

### 每阶段统一完成条件

1. 关联 issue/切片范围明确，方案/契约先行；
2. 生产实现不引入 Mock；测试用 fixture/注入端口；
3. 新增公开导出/路由/工具同步到类型、i18n、治理表、能力探测与测试；
4. 运行门禁：`app` `typecheck`、`lint:arch`、`lint:infra`、`lint:size`、`lint:health`、`check:circular`；client `test`/`typecheck`/ESLint；`i18n:check`；相关 PDF/office 测试；架构健康基线按规则更新；
5. 更新本方案进度/验收记录，不把未验证项并入已交付。

---

## 8. API、任务与错误模型设计

### 8.1 REST API（新增 `/v1/pdf/*`）

由 `app/src/entrypoints/officeRouteFacades.ts` 分发到 `app/src/modules/pdf/api/pdfHandlers.ts`；所有 handler 仅做 HTTP/鉴权/路径校验/错误映射，业务服务在 `@openliri/office-pdf`。

| 方法与路径 | 请求 | 响应/用途 |
|---|---|---|
| `GET /v1/pdf/capabilities` | 可选 `?refresh=1` | 返回操作列表、分组、风险/可用性、缺失依赖（pdftoppm/qpdf/gs/ocr/libreoffice/officecli 等）；UI 与 AI 共用 |
| `POST /v1/pdf/jobs` | JSON：`{ operation, inputs: [{ path, pages? }], options, overwrite? }` 或上传后传入受管路径 | 创建 job；返回 `id/status/progress/outputs`；短操作可立即 `completed`，长操作 `queued/running` |
| `GET /v1/pdf/jobs/:id` | — | 查询状态、阶段进度、结果文件元数据、结构化错误；重启后可恢复记录 |
| `POST /v1/pdf/jobs/:id/cancel` | — | 请求取消运行中任务（幂等）；清理临时产物不删除已交付输出 |
| `DELETE /v1/pdf/jobs/:id` | — | 删除任务记录/临时文件（明确不删除用户输出文件，除非显式参数） |
| `GET /v1/pdf/jobs?limit=&status=` | 可选 | 最近任务列表（按当前用户/租户/会话策略过滤） |

- 文件上传复用现有 Office 上传/文件白名单：`POST /v1/doc/upload` 或复用 `/v1/doc/*` 的文件选择与 `/api/file/stream` 鉴权流；不在 PDF 模块复制第二套任意路径读写接口。
- 操作输出默认写到 `resolveOutputDir()` 下的新文件；返回相对/受管路径元数据供 UI 通过既有 `/api/file/stream?path=` 预览/下载；覆盖已有文件必须 `overwrite:true` 且先写入 Office 历史/备份（复用 `OfficeHistoryStore` 或同口径）。
- 批量操作在 job 内以多个 step/output 表示，不做“无界 Promise.all”；并发度与队列容量受配置/渲染队列约束（可复用 `renderService.withRenderQueueSlot` 的排队思路或 app 注入队列端口）。

### 8.2 统一类型（示意，实施时放 `office-pdf/types.ts`）

```ts
export type PdfOperationId =
  | 'merge' | 'split' | 'extract_pages' | 'remove_pages' | 'reorganize'
  | 'rotate' | 'auto_rotate' | 'crop' | 'scale_pages' | 'page_numbers'
  | 'n_up_layout' | 'booklet_imposition' | 'single_large_page' | 'overlay_pdfs'
  | 'insert_blank' | 'insert_pages' | 'remove_blank_pages' | 'compress'
  | 'watermark' | 'add_stamp' | 'add_text' | 'add_image' | 'metadata'
  | 'edit_toc' | 'attachments' | 'extract_images' | 'convert' | 'ocr'
  | 'inspect' | 'show_js' | 'compare' | 'classify' | 'auto_rename'
  | 'encrypt' | 'decrypt' | 'permissions' | 'sanitize' | 'flatten' | 'repair'
  | 'unlock_forms' | 'form_fill' | 'auto_form_detection' | 'sign'
  | 'cert_sign' | 'validate_signature' | 'timestamp_pdf' | 'remove_cert_sign'
  | 'redact' | 'check_accessibility' | 'pipeline' | 'remove_annotations'
  | 'remove_images' | 'annotate' | 'text_edit';

export type PdfJobStatus =
  | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface PdfJob {
  id: string;
  operation: PdfOperationId;
  status: PdfJobStatus;
  progress: { current: number; total: number; label?: string };
  inputs: string[];
  outputs: PdfOutputFile[];
  error?: PdfErrorPayload;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}
```

> 注：以上为方案级类型草案；实施时以 JSON Schema/工具 schema 和单测锁定字段。状态分支必须用枚举/常量，禁止字符串散落匹配（CS02）。

### 8.3 错误与能力模型

- 新增 `PdfError extends AppError`（遵循 R01-002，替代散落 `Error`），建议错误码：
  - `INVALID_ARGUMENT` / `PAGE_RANGE_INVALID` / `UNSUPPORTED_OPERATION` / `UNSUPPORTED_FORMAT`
  - `FILE_NOT_FOUND` / `FILE_ACCESS_DENIED` / `OUTPUT_CONFLICT`
  - `ENCRYPTED` / `INVALID_PASSWORD` / `CORRUPT_PDF`
  - `DEPENDENCY_UNAVAILABLE` / `DEPENDENCY_TIMEOUT`
  - `JOB_NOT_FOUND` / `JOB_CANCELLED`
  - `REDACTION_VERIFICATION_FAILED` / `SIGNATURE_INVALID` / `PDFA_VALIDATION_FAILED`
- HTTP 映射：参数/范围 400；禁止访问 403；不存在 404；冲突 409；加密/格式/校验失败 422；依赖不可用/超时 503/504；未知 500；取消沿用现有取消语义（不伪造 200 成功）。
- `capabilities.ts` 每个操作声明 `dependencies`（如 `pdf-lib`、`pdfjs`、`pdftoppm`、`qpdf`、`ghostscript`、`easyocr-worker`、`libreoffice`、`officecli`）与 `availability`；不可用原因用枚举 + i18n 文案，UI 禁用并解释，服务端拒绝并返回 `DEPENDENCY_UNAVAILABLE`。

### 8.4 任务与观测

- 任务记录持久化：`PdfJobStorePort` 由 app 注入（本地用户数据目录；遵循 R08-001 跨重启状态持久化）；记录不包含 PDF 密码/证书密码。
- 进度：按操作阶段上报（页渲染/OCR/压缩/转换/签名），支持取消检查点与子进程终止；
- 日志/审计：通过 `Logger`/`OfficeAuditLogger` 同口径记录操作类型、输入输出文件名、耗时、结果、错误码；不记录文件内容、密码、token；
- 临时文件：复用 `resolveTempDir()` 与 PDF 渲染 TTL 清理机制；任务完成/失败/取消都清理临时目录；
- 任务数量/大小/时长限制可配置，默认值需有明确上限并在文档中列出（建议：单文件 100MB 初版、页数按操作设上限、OCR/转换默认超时 300s，具体以配置常量集中定义）。

---

## 9. 前端与交互方案

### 9.1 路由与入口

- 在 `client/src/routes/index.tsx` 新增懒加载路由 `/office/pdf`（与 `/office/doc`、`/office/mail` 同级）；可支持 `/office/pdf?file=<name>&tool=<id>` 深链，从现有 PDF 预览/文档管理页直接带入文件与工具。
- 入口：
  - `OfficeDocPage.tsx` 的 PDF 类型筛选/文档行增加“PDF 工具”入口（已选中 PDF 时可直接打开工具）；
  - `LeftPanel.tsx` / 办公子导航增加“PDF 工具”入口（不挤占 QuickCreate 三卡，或作为可配置卡片，按 UI 评估）；
  - 现有 `CenterPanel` PDF 预览工具栏增加“更多 PDF 工具”跳转（携带当前文件）。
- 复用 `FileList`/`OfficeStore.fileList` 与 `officeApi.uploadDoc`；不另建 PDF 文件仓库。

### 9.2 页面结构（`client/src/components/views/office/pdf/`）

```text
OfficePdfPage
├─ Header：标题 / 当前文件 / 上传/选择 / 任务历史开关
├─ LeftToolCatalog：搜索 + 分类（页面 / 编辑 / 转换 / 安全 / 检查 / 自动化）
│   └─ 每项显示图标、名称、可用性 badge（依赖缺失时禁用 + tooltip）
├─ CenterWorkspace
│   ├─ 文件选择/拖拽区（空态）
│   ├─ PdfPreview（复用 ChatArea/PdfPreview；可选页面选择/缩略图/批注层）
│   └─ 结果切换（原文件 / 输出结果 / 对比视图）
└─ RightPanel
    ├─ ToolOptionsPanel（按 operation registry 渲染表单；文件/页范围/风险确认）
    ├─ RunButton（本地校验 + 提交 job；写/破坏性操作二次确认）
    └─ PdfJobPanel（进度、取消、重试、输出下载/打开/保存）
```

- **复用与抽取**：`PdfPreview.tsx` 现有渲染/文本层/搜索/大纲/缩放/重试不重写；若页面选择、缩略图或批注需要共享，抽取 `usePdfDocument`/`PdfPageCanvas` 等 hook/子组件，保持现有 Chat/视图行为不变（现有 `filePreviewOffice.test.tsx`、`pdfPreviewRetry.test.tsx`、`CenterPanel.test.tsx` 等回归）。
- **工具表单**：参数校验以 `office-pdf` registry/共享 schema 定义为准；前端只做即时提示，后端必须再次校验（不能只靠 UI）。不可用工具不提交、不显示伪造可用态。
- **结果与安全**：默认另存新文件；覆盖模式需显式勾选并显示提示；敏感操作（脱敏/删除/加密/签名/修复）在提交前展示影响与不可逆说明；所有输出走既有下载/系统打开/预览能力。
- **i18n/主题/可访问性**：沿用 `client/src/i18n/locales/{zh,en}/workspace-office.ts`（保持 `i18n:check` 100%），使用主题 token（不新增 themeTokenRatchet 违规）；键盘可操作、ARIA label、loading/error/empty 三态完整；大列表虚拟化沿用现有模式。
- **移动/窄屏**：工具目录可折叠为下拉/抽屉，预览区优先；保证现有 office 响应式布局不回归。

---

## 10. AI 工具与能力包策略

### 10.1 Wire 工具分层（避免模型上下文爆炸）

| 工具 | 定位 | 风险/审批建议 | 说明 |
|---|---|---|---|
| `pdf`（已有） | 兼容入口：生成 + 现有 12 个 organise 动作 | 保持现有 `riskClassFor`：`extract`/`info` 只读，其余写；新 action 增加时逐项映射 | 不破坏已有技能/测试；内部委托 `office-pdf` |
| `pdf_pages`（新增） | 页面组织：merge/split/extract/remove/reorganize/rotate/crop/insert/scale/overlay/layout/booklet/single/remove_blank/auto_rotate/compress/extract_images | 写操作需审批；删除/压缩覆盖等提升等级 | 工具 schema 用 action enum + requiredAnyOfByOp；复用现有 pdf 输出 schema 风格 |
| `pdf_edit`（新增） | 内容编辑：watermark/stamp/text/image/page_numbers/metadata/TOC/attachments/form/annotate | 写操作；脱敏/表单/签名等破坏性另归安全 | 图片/字体需校验；输出新文件 |
| `pdf_security`（新增） | 安全/修复：encrypt/decrypt/permissions/sanitize/flatten/repair/redact | 高/破坏性需审批；密码不进入模型上下文/日志 | 需 sidecar 能力探测；真脱敏未验证前不暴露为默认成功 |
| `pdf_inspect`（新增） | 只读检查：inspect/show_js/compare/classify/validate_signature/check_accessibility | `read` 免审批（仍受路径/隐私约束）；AI 云端分类另需审批 | 只读报告/提取，不执行 JS |
| `media_pdf_extract`（已有） | 文本/OCR/视觉/渲染页抽取 | 保持既有风险与 `allowCloudUpload` 审批 | 不重复新增 `pdf_extract_text` |
| `document_render`（已有） | 文档页渲染为图片 | 保持只读/临时输出语义 | 不重复新增 `pdf_render` |
| `file_convert`（已有） | 文件转换（PDF↔Office/MD/PDF 等） | 保持既有风险/输出目录语义 | 扩展转换矩阵而不另造 `pdf_convert` |

> 是否启用新分组工具、默认是否进入模型工具面由披露测量（`measure:tool-disclosure`）与风险一致性门禁决定；初期可先走 `tool_search` 发现/按任务启用，**不要让 57 项直接进入默认系统工具面**。

### 10.2 工具实现要求

- 新增工具按现有 `Tool`/`BaseTool` 契约实现：`params`、`requiredAnyOfByOp`、`riskClassFor`、`isReadOnly`、`outputJsonSchema`、`failureKind` 映射、`searchHint`/aliases；
- 工具名、参数、风险、分类同步到：`TOOL_NAME_CONSTANTS`（如涉及生成常量）、`officePacks.ts`、`builtinToolRegistry.ts`、`ToolManagerUtils.ts`、`PACK_TOOL_FACTORY_KEYS`、`toolCategories.ts`、风险/治理登记与门禁测试（`riskClassDeclared`、`toolOutputJsonSchema`、`toolFailureKindCoverage` 等）；
- 工具只做参数适配与结果摘要，实际执行调用 `office-pdf/api/pdfApiService`（或通过 app 注入执行端口），不复制操作算法；
- 输出摘要遵循“结果落盘 + 可用路径/回执”，不把大文件二进制塞进模型上下文；失败必须 `success:false` + 明确 failureKind/reason，不伪造成功。

---

## 11. 复用、依赖与打包策略

### 11.1 复用优先清单

| 需求 | 复用现有 | 避免的做法 |
|---|---|---|
| 矢量子集/合并/旋转/裁剪/水印/页码/元数据/拆页 | `packages/infra/src/media/doc/pdfPageOperations.ts` | 在 `office-pdf` 重写 pdf-lib 操作 |
| 页码范围解析 | `packages/infra/src/media/pdf/PdfPageSelection.ts` | 各 handler/工具各自 parser |
| PDF 文本/结构/目录/元数据 | `PdfTextLayer.ts`、`PdfDocumentExtractor.ts`、`PdfPreview` outline | 第二套 pdfjs 加载器 |
| 页面渲染/空白检测/渲染队列 | `PdfPageExtractor.ts`、`renderService.ts` | 新装另一套渲染器/重复空白算法 |
| OCR/视觉/云上传开关 | `PdfExtractTool` + `KnowledgeWorkerGuard`/OCR port（通过 app/端口注入，不在 `office-pdf` 反向 import knowledge） | 在 PDF 包直接耦合 `packages/knowledge`；默认云端上传 |
| 文件转换 | `FileConvertTool.ts`、`converter/*`、`officeExportService.ts`、LibreOffice/OfficeCLI | 新建独立 converter registry |
| 输出路径/历史/审计/日志/错误 | `resolveOutputDir`、路径白名单、`OfficeHistoryStore`、`OfficeAuditLogger`、`Logger`、`AppError`/`sendApiError` | 新造路径/日志/错误信封 |
| 前端预览/文件流 | `PdfPreview.tsx`、`FilePreviewContent.tsx`、`/api/file/stream`、`downloadPreviewFile` | 另做 PDF 查看器 |

### 11.2 依赖与 sidecar 决策

**已有直接可依赖（无需新增第三方大件）**：`pdf-lib`、`@pdf-lib/fontkit`、`pdfjs-dist`、`sharp`、`@napi-rs/canvas`（均已在 `packages/infra`/根 package 声明）；可选系统工具 `pdftoppm`（poppler）、LibreOffice、OfficeCLI、EasyOCR worker（已在现有环境与 `officeExportService`/`renderService`/OCR 链路中使用）。

**后续阶段按能力探测引入的可选 sidecar（不放首版硬依赖）**：

| 候选能力 | 候选依赖/适配 | 阶段 | 说明 |
|---|---|---|---|
| 加密/解密/权限/修复/部分清理 | `qpdf`（可选系统 sidecar，不随默认安装包捆绑） | 3A | 能力探测；密码只在内存；未安装/探测失败即不可用并说明原因 |
| 压缩/PDF/A/部分内容流重写 | Ghostscript (`gs`)（可选系统 sidecar，不捆绑）；MuPDF 不作为默认方案 | 1B/2B/3B | 有限压缩可用 pdf-lib 内置实现并如实标注；强压缩/PDF-A 依赖可选 `gs`，许可证/打包评审不过则保持不可用 |
| 图片提取/扫描 | `pdfimages`（poppler，可选系统 sidecar） | 1B | `pdftoppm` 同属 poppler，可统一探测；pdfjs image operator 作为备选；不新增硬依赖 |
| 数字签名/验签/时间戳 | Phase 3B 先用 MIT/BSD Node 库 PoC（`@signpdf/*` / `node-forge` 等，PoC 后锁版本）；不捆绑系统证书库/TSA 客户端 | 3B | 证书签名/时间戳默认关闭，显式配置证书/TSA 后启用；验签只读独立可用；不得把视觉签名冒充证书签名 |
| 可搜索 OCR 文本层 | 复用现有 EasyOCR worker + pdf-lib 不可见文字层 | 2A | 不新增第二套 OCR；控制内存与页数限制 |

**决策（2026-12-31 已确认）**：Phase 0–2A 只用现有依赖完成页面/编辑/转换/OCR/检查底座；**默认安装包不捆绑任何新 sidecar**，qpdf/poppler(`pdfimages`)/Ghostscript 只按可选系统能力探测启用；缺少依赖或评审未通过时输出 `unavailable + reason`，不为“功能齐全”引入未经评估的系统依赖。证书签名/时间戳默认关闭，详见 §14.3。同步更新 `packages/office-pdf/package.json`、`app/package.json`/根依赖、`officePacks.ts` 的 `npmDependencies`/`sidecars` 与 `DROP_OFFICE` 构建验证。

---

## 12. 安全、隐私与可靠性要求

1. **本地优先**：PDF 解析/渲染/OCR 默认本地执行；云端视觉/分类/表单 AI 只在用户显式开启且有审批时启用，明确告知上传范围；不可用/超时如实失败。
2. **路径安全**：所有输入来自受管文件列表/上传路径并通过现有白名单与路径规范化；拒绝路径穿越/未授权绝对路径；输出限制在 `resolveOutputDir()`（或用户选择的安全输出目录）；sidecar 使用参数数组（`execFile`/spawn 无 shell），不把用户文件名拼进命令行；文件名/内容可含中文与特殊字符测试。
3. **密码/证书**：PDF 密码、证书口令、签名私钥只在调用栈内存中存在；不写任务记录、日志、缓存、错误详情；错误密码返回 `INVALID_PASSWORD`，不泄露细节；任务记录可标记需要敏感参数的字段名但不存值。
4. **真脱敏**：Phase 3B 前不得提供“安全脱敏”按钮；实现时优先内容流移除并验证输出文本/图像中无被脱敏内容；无法验证时拒绝返回成功；允许的安全回退是明确标注的栅格化重建（丢失文本但内容已移除）。
5. **不执行 PDF JS**：`show_js`/`inspect` 只提取/展示文本，绝不 `eval`/执行；`sanitize` 移除 JS/嵌入文件等危险对象并出报告；HTML 转换不执行外部危险内容，复用现有 HTML 安全策略。
6. **签名语义真实**：视觉签名与证书签名分开命名；验签报告区分密码学有效、证书链可信/未知、时间戳有效、文档篡改；不能只看“存在签名字段”就报有效。
7. **资源与稳定性**：文件大小/页数/并发/超时/输出大小限制集中在配置并返回明确错误；长任务走队列/子进程并支持取消与终止；临时目录 TTL 清理；服务重启后任务状态可恢复/标记中断，禁止纯内存任务表（R08-001）。
8. **不可逆操作**：删除/覆盖/压缩覆盖/脱敏/修复/签名移除等有二次确认与审计日志；默认不覆盖源文件，覆盖前写历史备份；输出失败不留下半成品冒充结果（原子写临时文件再 rename）。
9. **错误处理与日志**：统一 `PdfError` → `sendApiError`；所有失败记录结构化日志（模块/operation/jobId/错误码/耗时），不记录正文/密码；不吞异常、不用字符串匹配业务状态（CS02）。
10. **能力探测**：启动/刷新时探测运行时依赖并缓存，依赖缺失不崩溃、UI 显示原因；不把未安装依赖的入口显示为可用。

---

## 13. 测试与验收计划

### 13.1 测试层级

| 层级 | 范围 | 关键用例 |
|---|---|---|
| 单元（`app/tests/pdf/**` 或包内测试） | 参数校验、页码范围、错误码、能力注册表、公式/尺寸/拼版计算、路径校验、job 状态机 | 空页/越界/重复页/页序；加密/损坏/错误密码；颜色/字体/中文水印；重复/取消；状态分支 |
| 原语测试 | `pdfPageOperations.ts` 新增函数 | 矢量页复制/旋转/裁剪/插入/叠印/缩放/页面尺寸；输出可被 pdfjs 解析且页数/文本保留预期 |
| 服务/API 集成 | `app/src/modules/pdf` handler + `office-pdf` 服务，使用真实临时目录与 fixture PDF（不 mock 生产逻辑；端口可注入 fake） | `/v1/pdf/capabilities`；创建/查询/取消 job；输出文件落盘；覆盖需确认/备份；错误映射 400/403/404/422/503；大文件限制 |
| 工具契约 | `pdf` 旧 action 回归 + 新分组工具 schema/风险/失败归因 | `toolOutputJsonSchema`、`riskClassDeclared`、`toolFailureKindCoverage`；旧 `pdf` 输出不变；新工具 requiredAnyOfByOp |
| 前端组件 | `OfficePdfPage`、工具目录、参数表单、任务面板、PdfPreview 抽取回归 | 文件选择/上传、工具禁用原因、提交/进度/取消/结果、失败显示后端 message；现有 `PdfPreview`/`CenterPanel`/`filePreviewOffice` 不回归 |
| E2E（Playwright） | 浏览器真实流程 | 打开 `/office/pdf` → 选 PDF → merge/split/watermark/compress/OCR（按环境可用）→ 结果预览/下载；缺依赖显示不可用；长任务取消 |
| 安全/隐私 | 路径穿越、特殊文件名、shell 元字符、日志泄密、真脱敏验证、JS 不执行 | 密码不出日志/任务；输出路径受限；脱敏后提取文本无原内容；`show_js` 不执行脚本 |
| 性能/稳定性 | 大 PDF（多页/含图）、批量、并发、内存/临时文件清理 | 渲染队列/页懒加载；取消后子进程终止；任务重启恢复；临时目录清理 |
| 打包/裁剪 | 客户端 build、后端 `DROP_OFFICE` / `DROP_MEDIA` 构建、sidecar 缺失环境 | `office-pdf` 不进入默认 core 静态图；可选 worker/路由不被错误打包；能力探测结果正确 |

### 13.2 门禁与验收

- 前端：`client` 的 `test`、`typecheck`、ESLint；`i18n:check` 100%；主题/导航/i18n literal ratchet 不回归；
- 后端：`app` 的 `typecheck`、`lint:arch`、`lint:infra`、`lint:size`、`lint:health`、`check:circular`、相关源码守卫测试；工具栏 schema/risk 门禁；`bun test` 相关 PDF/office/tool 测试；
- 构建：客户端 `vite build`；至少一个含 Office pack 与一个 `DROP_OFFICE` 变体构建通过；
- 每个 Phase 的出口标准：该阶段矩阵项全部具备“能力探测 → API → UI（或明确无 UI）→ 工具（如适用）→ 测试 → 权限/审批 → 错误映射 → 文档/进度记录”闭环；未完成项不得标为可用。

---

## 14. 风险、依赖与已确认决策

### 14.1 主要风险

1. **sidecar 跨平台打包**：qpdf/Ghostscript/poppler/signpdf 等会增大安装包并涉及许可证/Windows 路径；缓解：已确认默认安装包不捆绑新 sidecar，Phase 0 先做能力探测与适配接口，Phase 1–2A 不引入硬依赖，按需启用可选系统能力（见 §14.3）。
2. **数据安全承诺风险**：脱敏、签名、PDF/A、无障碍若实现不彻底会误导用户；缓解：严格分阶段与验证测试，未验证能力标 unavailable/experimental，不写“安全/合规已保证”。
3. **UI/API/工具三套漂移**：registries 不统一会重复参数/错误码；缓解：`office-pdf/capabilities.ts` 单一事实源 + 契约测试 + 共用服务。
4. **模型工具面膨胀**：新增 4 组工具会提高审批/上下文成本；缓解：分组、按 pack/披露测量、先 UI 后工具、旧 `pdf` 兼容并保留 `tool_search` 发现路径。
5. **长任务资源管理**：OCR/压缩/转换可能占用内存/CPU，取消不彻底会遗留子进程；缓解：持久化 job、队列并发限制、超时/取消检查、临时目录 TTL。
6. **旧代码路径与拆分包边界误用**：旧 `packages/office`/`officeHandlers.ts` 仍存在，容易被顺手堆逻辑；缓解：架构门禁、代码审查清单、路径别名只暴露新包；旧文件只做兼容 re-export。

### 14.2 已确认默认决策（2026-12-31）

| 决策 | 默认选择 | 状态 |
|---|---|---|
| PDF 领域包 | 新建 `packages/office-pdf`，不并入 `office-doc`/旧 `office` | 已确认 |
| app 装配 | 新建 `app/src/modules/pdf`，路由由 `officeRouteFacades` 新分发器接入 | 已确认 |
| 首批范围 | Phase 0 → 1A → 1B，随后 2A/2B/3A/3B | 已确认 |
| 底层机制 | `pdfPageOperations.ts` 与 `infra/media/pdf` 保留在 infra，不复刻 | 已确认 |
| 模型工具 | 保留 `pdf`/`media_pdf_extract`/`document_render`/`file_convert`，新增 4 个分组工具（`pdf_pages`/`pdf_edit`/`pdf_security`/`pdf_inspect`），按披露预算决定默认可见性 | 已确认（默认可见性按披露测量后定） |
| sidecar 策略 | 默认不捆绑新 sidecar；现有依赖优先，新 sidecar 仅能力探测后按需启用 | 已确认（细则见 §14.3-1） |
| 云端行为 | 本地 OCR/处理默认；云端视觉/分类/表单检测仅显式开启并走审批 | 已确认 |
| UI 入口 | `/office/pdf`，并支持 `/office/pdf?file=&tool=` 深链 | 已确认 |

### 14.3 已确认的待决策项（2026-12-31，按建议确认）

| 待决策项 | 已确认决定 | 执行边界 / 验收 |
|---|---|---|
| 1. sidecar 最终组合与打包/许可证策略 | **默认安装包不捆绑任何新 sidecar**。`qpdf` 作为 3A 加密/解密/权限/修复/清理的可选系统 sidecar；`pdfimages`（poppler）作为 1B 图片提取的可选系统 sidecar，与现有 `pdftoppm` 统一探测；Ghostscript（`gs`）仅作为 2B 压缩/PDF-A 的可选系统 sidecar，若许可证/打包评审不通过则该能力保持 `unavailable`；MuPDF 不纳入默认方案。无 sidecar 时：1B 压缩可提供 pdf-lib 有限重写并明确标注“不重采样图片”，其余依赖能力禁用并说明原因。 | 能力探测单一入口；缺依赖返回 `DEPENDENCY_UNAVAILABLE`/UI 禁用；密码只在内存；Phase 0 落探测接口，不在打包中新增二进制。 |
| 2. 证书签名/时间戳是否默认能力 | **默认关闭，作为可选/企业能力**。通过设置/特性开关（如 `pdf.certSign`，默认 `false`）启用；证书由用户显式提供 PKCS#12/证书文件，不自动读取系统证书库；时间戳仅在显式配置 RFC 3161 TSA 端点后可用。Phase 3B 先用 MIT/BSD Node 库做验证性 PoC，通过后锁版本；验签（只读）独立可用。视觉签名与证书签名分开命名。 | 默认安装无证书访问/TSA 请求；关闭时工具不注册/接口不可用；无证书/端点/库时 UI 与 API 均明确不可用；签名/验签测试覆盖错误密码、损坏签名、未知信任链。 |
| 3. PDF 文本编辑与完整批注协作是否立项 | **`pdfTextEditor` 不纳入 Phase 0–2，也不作为本期交付承诺**；仅在 Phase 3B 做可行性 PoC 并置于实验开关后，若立项则单独立项。基础批注（高亮/评论/保存为新 PDF）可作为 Phase 2B/3B 的有限范围；**不做多人实时协作**。 | 未通过 PoC 前 UI 不提供“文本编辑”可点击入口；基础批注不覆盖源文件，输出独立 PDF/注释文件；实验能力明确标识。 |
| 4. 是否拆独立 `OFFICE_PDF_PACK` / `DROP_PDF` | **Phase 0–1 保持现有 `OFFICE_DOC_PACK` 与 `DROP_OFFICE`**，不新增 pack 或 feature flag。Phase 2 结束前基于工具披露预算、包体大小与构建数据评估；只有达到明确需求门槛再单独立项拆分。 | Phase 0–1 不改变既有 pack 契约；`DROP_OFFICE` 下 PDF 领域与路由动态排除；评估数据进入 Phase 2 验收记录后再决定。 |

> 注：以上为已确认的范围/策略决策；具体 sidecar 适配器、签名库版本与 PoC 是否通过仍按各阶段技术门槛验证，验证失败时对应能力保持 `unavailable` 或延后，不改变已确认的默认关闭/不捆绑/单独立项边界。

---

## 15. 参考依据与核对路径

- 参考工具注册表：`E:\PY\Documents\CODES\REF\BA_REF\Stirling-PDF-main\Stirling-PDF-main\frontend\src\editor\core\data\useTranslatedToolRegistry.tsx`（57 个功能工具 + 4 个链接项）；工具分类与工作台：`frontend/src/editor/core/data/toolsTaxonomy.ts`；工具 UI 目录：`frontend/src/editor/core/components/tools/*`；后端工具/任务实现组织：`app/core/src/main/java/**`、`engine/src/stirling/**`。
- 最新 Liri 基线：`5a5195e6b` → 落盘时 `4e68a4a1b`（2026-12-31；中间仅 docs/spec 提交）；office 拆分提交可追溯 `50c3c49e6`（office-doc/mail/calendar 拆分）、`2bb0d9942`（office/media 解耦）；本轮核对的主路径见 §3.1、§5.3。
- 本方案不包含业务代码改动；4 项待决策已于 2026-12-31 按建议确认并更新至 §14.3；后续实施按 Phase 拆分为独立 issue/切片，遵循 `AGENTS.md` 与 `.trae/rules/` 的门禁与完成总结模板。
