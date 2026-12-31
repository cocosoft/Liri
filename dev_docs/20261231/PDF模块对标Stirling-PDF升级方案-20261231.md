# PDF 模块优化方案（学习 Stirling-PDF 实现，优化现有办公 PDF 能力）

> **性质**：只读研究 + 优化方案落盘（本轮不改业务代码）。
> **修订说明（2026-12-31）**：本文件替代同日早先的“功能对标/迁移清单”版本。正确目标是**学习参考仓库的工程实现和可靠性做法，用来优化 Liri 现有办公 PDF 功能**，不是把 Stirling-PDF 的 57 个工具迁入 Liri，也不新建一个 Stirling 式 PDF 工具箱。
> **基线**：代码核对起点 `5a5195e6b`（2026-12-31）；本次修订时 `HEAD` 约为 `4e68a4a1b` 之后的主线提交（区间无 PDF/office 业务代码变化；工作区仅有无关 `.screenshots/`）。
> **参考快照**：`E:\PY\Documents\CODES\REF\BA_REF\Stirling-PDF-main\Stirling-PDF-main`（只学习方法、参数校验、资源管理、错误语义、交互与测试思路，不复制代码/品牌/资源）。
> **最新架构约束**：office 已拆分 `@openliri/office-doc` / `@openliri/office-mail` / `@openliri/office-calendar`；PDF 底层在 `packages/infra`，AI 适配在 `packages/tool-office` / `tool-media`，HTTP 在 `app/src/modules/doc` + `app/src/entrypoints/officeRouteFacades.ts`，前端预览在 `client/src/components/ChatArea/PdfPreview.tsx`。本方案不向旧 `@openliri/office` 单体或 1954 行 `officeHandlers.ts` 堆逻辑。

---

## 0. 结论摘要

1. **学实现，不学功能目录。** 参考仓库值得学的是：`CustomPDFDocumentFactory` 的资源分级加载/并发闸门/非破坏读取，`TempFileManager` 的托管临时文件与清理，页面操作的输入校验/交互对象保留/孤儿表单清理/输出上限，压缩的 best-of 与“无收益返回原字节”，OCR 的预检/语言可用性/已有文本策略/取消与进度，脱敏的“策略显式 + 验证失败即失败（fail-closed）”，Job API 的所有权/取消/多结果语义，以及前端统一的操作状态机、预检、缓存和失败上报。
2. **现有 PDF 能力足够作为优化对象。** Liri 已有 PDF 预览（逐页 canvas/文本层/搜索/大纲/缩放/worker 修复）、PDF 生成、矢量页操作（merge/split/extract/delete/rotate/reorder/crop/insert/watermark/page numbers/metadata）、PDF↔Office/Markdown 转换、文本/OCR/视觉抽取、页面渲染、Office 导出/打印 PDF。问题主要在**资源/并发/原子性/交互对象保真/预检与取消/错误与观测/测试覆盖**，不是缺 50 个入口。
3. **主要优化机会（按收益/风险排序）**：
   - **P0 运行时硬化**：`PDFTool` 目前对每个输入 `readFileSync` 整文件入内存、无大小/并发限制、无统一预检；直接 `writeFileSync` 到输出目录，非原子写，失败可能留半成品；split 多文件无事务/回滚；输出文件名存在时可能静默覆盖非源文件。→ 统一异步加载、资源上限/并发闸门、输入预检、原子输出与失败清理、输出冲突策略。
   - **P0 页面操作语义保真**：学习 Stirling 在 split/delete/rearrange 中保留 AcroForm、裁剪孤儿表单字段、删除前校验“至少保留一页”、限制输出页数、先校验后变更。Liri 的 pdf-lib `copyPages` 路径需用 fixture 验证表单/注释/书签/链接/孤儿字段行为，并补齐“先校验后写、保留/清理策略”。
   - **P1 OCR/抽取/渲染/转换**：对齐/评估 OCR DPI 与语言可用性预检、已有文本页是否重复 OCR 的策略、页级取消/进度、渲染队列/临时清理、OCR worker 复用与错误可读性；转换/导出复用现有校验并补输出验证/清理，不新增转换格式清单。
   - **P1 预览与客户端体验**：复用参考的 per-file probe cache 思路（按 fileId+size+mtime 失效，绝不缓存加密/密码信息），为 PDF 预览/导出增加轻量预检与缓存；取消过期的 PDF 获取/渲染请求（现有 `/api/file/stream` 请求带 signal）；统一错误展示与失败分类，不复制其 57 个工具目录。
   - **P2 可观测与门禁**：为现有 PDF 操作建立 fixture 语料库（正常/加密/损坏/扫描/表单/批注/大纲/大文件/多页/特殊文件名）和性能、内存、输出校验、取消/清理回归门禁，防止后续优化退化。
4. **明确不做**：不迁移 Stirling 的签名/表单/脱敏/PDF-A/水印工具箱/多工具页面/57 个工具菜单；不新建 `packages/office-pdf`、不新建 `app/src/modules/pdf`、不新增 `/v1/pdf/*` 大 API、不新增 `/office/pdf` 巨型工具箱、不引入新的 sidecar/依赖（除非未来另立专项，按参考的原则评估）。参考实现中的高级能力只作为**设计准则与后续独立提案依据**。
5. **推荐执行顺序**：Phase 1（现有 PDF 运行时与页面操作可靠性/保真 + 测试语料）→ Phase 2（OCR/提取/渲染/转换优化）→ Phase 3（预览/客户端预检、取消、缓存与错误/观测优化）。每阶段有明确验收与可回退边界，不改现有 `pdf`/`media_pdf_extract`/`document_render`/`file_convert` wire 契约。

---

## 1. 参考仓库代码学习：具体做法与可借鉴原则

> 下表均来自本轮对参考快照源码的核对；参考项目使用 Java/PDFBox/JPDFium/React，Liri 使用 Node/pdf-lib/pdfjs/sharp/React，因此学习**原则与边界**，不机械照搬 Java 类或 API。

| # | 参考实现位置 | 具体做法 | 对 Liri 现有 PDF 功能的原则 |
|---|---|---|---|
| 1 | `app/common/src/main/java/stirling/software/common/service/CustomPDFDocumentFactory.java` | 按文件大小与剩余堆内存分级加载：小文件堆内、较大混合缓存、超大/内存紧张文件回退；大文件非破坏性就地读取；并发操作有 `Semaphore` 闸门；权限/只读与资源缓存控制 | 在 Liri PDF 页操作/生成/转换入口引入**自适应加载与限流**：输入异步读取、按大小/页数设上限、并发队列、避免同步整文件读取阻塞事件循环；原始文件只读不写；失败释放资源 |
| 2 | `app/common/src/main/java/stirling/software/common/util/TempFileManager.java`、`TempFile.java`、`TempFileRegistry.java`、`TempFileConfiguration.java` | 临时文件统一注册/追踪/TTL 清理/关闭钩子；输入输出临时文件由管理器创建与删除；失败路径显式 close/delete | Liri 现有 `PdfPageExtractor` 有渲染 temp TTL、`PDFTool` 有 `mkdtempSync` 但页面操作直接写最终输出；应统一**临时产物追踪、全失败路径清理、先临时写后发布** |
| 3 | `app/core/src/main/java/stirling/software/SPDF/controller/api/MergeController.java` | 多文档按顺序合并；损坏/不可读文件排序安全兜底；文档 try/finally 关闭；失败关闭中间文档；可选按文件元数据/名称排序；合并 TOC 页码映射 | Liri `merge` 应保证**输出验证、失败清理、确定性排序与明确错误**；排序/元数据读取失败不能导致整批异常或错误合并顺序；不把“新增 TOC”当现有必须项（可作为后续独立增强） |
| 4 | `SplitPDFController.java`、`RearrangePagesPDFController.java` | 移除/拆分前完整校验页码；禁止删光全部页；按倒序删除；输出页数上限（100000）防内存爆炸；表单存在时走保留 AcroForm 的路径，并 `FormUtils.pruneOrphanedFormFields` 清理孤儿字段；拆分生成 ZIP 且临时文件 try-with-resources | Liri 页面操作应**先完整校验再变更**、有输出页数/大小上限、保证交互对象一致性：保留可保留的表单/注释/书签/链接，至少清理孤儿 AcroForm 字段；多文件拆分需 staging + 失败回滚 |
| 5 | `app/common/src/main/java/stirling/software/common/util/FormUtils.java`、`GeneralUtils.requireValidPageSelection` | 统一字段类型识别、坐标/页序映射、表单字段提取/清理；统一的页码范围校验函数（而不是各 handler 各自解析） | Liri 已有 `PdfPageSelection`，应继续作为唯一页范围入口；增加复用校验/上限/规范化（重复页、越界、空集、全删）并补表单相关 fixture 测试 |
| 6 | `app/core/src/main/java/stirling/software/SPDF/controller/api/misc/CompressController.java` | 多档优化循环，保留最小结果；自动目标大小逐级提升；若无收益返回原始字节（字节级一致）；依赖 group 能力检测，不可用明确 403 | 该“**best-of、无收益不改动、能力不可用如实告知**”原则适用于 Liri 现有 PDF 输出操作（生成/页面/转换）：不得输出更大的“优化”文件、不得假成功；未来若独立引入压缩，沿用此语义 |
| 7 | `app/core/src/main/java/stirling/software/SPDF/controller/api/misc/OCRController.java`、`OcrLanguages`、`OcrScanBackground` | OCR 渲染 DPI 选择（300）与渲染类型限制；校验所选语言是否已安装，无可用语言直接失败；已有 OCR 文本检测与跳过/强制策略，错误码可区分；OCR 引擎回退链；临时 PDF/ZIP 管理、进度/取消 | Liri `PdfExtractTool`（`media_pdf_extract`）应做**语言/引擎预检、DPI 基准评估（现默认 150，需基准后决定是否提高）、页级取消检查、失败页显式告警、临时目录全路径清理**；不要为每页重复初始化 worker |
| 8 | `RedactExecuteService.java`、`TextRedactionService.java`、`ManualRedactionService.java` | 脱敏策略显式区分 overlay / 内容流重写 / 图像 finalize；空目标/非法正则直接失败；超长词有上限；单次扫描多模式；引擎无法证明移除时 fail-closed（`requireVerified` / `rejectUnverifiable`），不允许自动降级为弱脱敏；脱敏块标记为 artifact | 作为 Liri **安全设计准则**：若未来做脱敏必须验证输出无残留，不能叠加黑框冒充；当前不迁移该功能；这条原则同时约束现有“删除/覆盖/水印/清理”类操作不得制造虚假安全承诺 |
| 9 | `app/core/src/main/java/stirling/software/common/controller/JobController.java`、`TaskManager.java`、`JobQueue.java` | 任务状态/结果/取消接口；队列位置；任务所有权校验且非所有者不泄露存在性；单文件流结果/多文件 JSON 列表；取消排队与未完成任务语义、已完成不可取消；失败任务返回错误；清理任务 | 当 Liri 把耗时现有操作（大批页面/OCR/转换）做成任务或后台执行时，采用同样的**所有权、取消、结果、失败、清理**语义；不把长任务只放内存或返回假成功 |
| 10 | `frontend/src/editor/core/services/pdfProbeCache.ts`、`pdfAccessService.ts` | PDF 探测结果按 fileId+size+mtime 缓存；记录 pageCount/加密/签名/权限等；加密/含密码结果不缓存；查询超时不阻塞；mtime/size 变化失效 | Liri 预览/文件列表可缓存**非敏感探测事实**（页数、是否需要密码等），按 `path+mtime+size` 失效；绝不缓存密码/解密后敏感数据；缓存失败不影响主流程 |
| 11 | `frontend/src/editor/core/hooks/tools/shared/useToolOperation.ts`、`fileProcessingService.ts`、`failureReporting.ts` | 单文件/多文件/自定义操作的共享状态机：文件资格/预检（受保护/签名/加密文件）、AbortController 取消、合并错误、输出元数据/缩略图、失败上报（不携带文件名/隐私，best-effort） | Liri 客户端 PDF 操作/预览应**收敛重复逻辑**：统一取消、预检、错误分类与可读提示、失败上报不含敏感路径/文件名（按现有 logger/审计规则）；不要求一次重写所有组件 |
| 12 | `app/core/src/main/java/stirling/software/SPDF/pdf/parser/*`、`TextFinder.java`、`utils/text/*`、`AutoRotateDetection.java`、`LimitedPDFRenderer.java` 等 | 文本查找/列布局/字体宽度/自动旋转分析/受限渲染器等细节算法都有专门模块与测试；对大文档/渲染设上限与拒绝条件 | Liri 继续复用现有 `PdfTextLayer`/`renderService` 等单一实现，不引入第二套解析；只把**限制、预检、输出验证与测试**补到现有模块 |

---

## 2. Liri 现有 PDF 链路与具体优化点

### 2.1 现有链路盘点（最新拆分代码）

| 现有功能 | 关键代码 | 当前实现要点 | 优化重点 |
|---|---|---|---|
| PDF 预览 | [`PdfPreview.tsx`](../../client/src/components/ChatArea/PdfPreview.tsx)、[`FilePreviewContent.tsx`](../../client/src/components/ChatArea/FilePreviewContent.tsx)、[`CenterPanel.tsx`](../../client/src/components/views/office/CenterPanel.tsx) | pdfjs canvas/文本层/搜索/大纲/缩放/懒渲染/重试；Vite worker 已改用 `?worker` 修复；文件由 `/api/file/stream` 取 Blob | 请求取消（`http.get` 支持 signal）、文件切换/卸载清理、轻量 probe 缓存、错误/不可用状态可读、避免无谓重复加载 |
| PDF 生成 | [`PDFTool.ts`](../../packages/tool-office/src/tool-office/PDFTool.ts) `generate`、`pdfFontSubset.ts`、`languageProfiles` | 文本/Markdown/HTML 等经内置或 Office 引擎生成；`readFileSync`/`writeFileSync` 同步 IO；中文子集化字体 | 异步/原子写、输出校验、覆盖保护、生成失败清理、测试补全 |
| PDF 页面操作 | `PDFTool.ts` 的 `executeOrganize`/`executeSplit`、[`pdfPageOperations.ts`](../../packages/infra/src/media/doc/pdfPageOperations.ts)、[`PdfPageSelection.ts`](../../packages/infra/src/media/pdf/PdfPageSelection.ts) | merge/split/extract/delete/reorder/rotate/crop/insert/watermark/page numbers/metadata；`pdf-lib` 页复制；范围解析；输出到 output 目录 | **核心优化区**：异步读取/大小↔页数上限/并发闸门、预检先于变更、表单/注释/书签/链接保真与孤儿清理、拆分原子发布、失败清理、输出非静默覆盖、输出重解析校验 |
| PDF 文本/OCR/渲染 | [`PdfExtractTool.ts`](../../packages/tool-media/src/tool-media/PdfExtractTool.ts)、[`PdfTextLayer.ts`](../../packages/infra/src/media/pdf/PdfTextLayer.ts)、[`PdfPageExtractor.ts`](../../packages/infra/src/media/pdf/PdfPageExtractor.ts)、[`renderService.ts`](../../packages/infra/src/media/doc/renderService.ts)、[`DocumentRenderTool.ts`](../../packages/tool-media/src/tool-media/DocumentRenderTool.ts) | `media_pdf_extract` 支持 auto/text/ocr/vision/render；EasyOCR 本地/云端视觉显式开关；页渲染 pdftoppm 优先/pdfjs 回退；渲染队列/TTL | OCR DPI/语言/worker 预检、页级取消/进度、重复 OCR 策略、错误和告警更清晰、全路径临时清理；页面渲染上限/超时/取消一致性 |
| PDF 转换 | [`pdfToOffice.ts`](../../packages/tool-office/src/tool-office/pdfToOffice.ts)、[`FileConvertTool.ts`](../../packages/tool-office/src/tool-office/FileConvertTool.ts)、[`PdfConverter.ts`](../../packages/tool-office/src/tool-office/converter/converters/PdfConverter.ts)、[`PdfDocumentExtractor.ts`](../../packages/infra/src/media/doc/PdfDocumentExtractor.ts) | PDF→Markdown/docx/xlsx/pptx（结构重建、非版式还原，扫描件 fail-closed）；Office/Markdown/HTML/txt→PDF；共享 pdfjs 抽取 | 预检/限制一致、输出原子写/校验、临时清理、错误映射；保持“非版式级”诚实说明；不新增格式迁移 |
| Office 导出/打印 PDF | [`officeExportService.ts`](../../packages/infra/src/media/doc/officeExportService.ts)、`app/src/modules/doc/api/officeHandlers.ts` 的 `handleDocExport`/`handleDocPrint`、[`OfficePrintView.tsx`](../../client/src/components/views/office/OfficePrintView.tsx) | Office 三件套→PDF/PNG 等；打印视图内联服务端 PDF；页范围切片复用 `pdfPageOperations` | 页面切片同样受益于资源/预检/输出校验；打印视图错误/重试/取消清理；不复制新 HTTP 面 |
| 下载/系统打开/文件流 | `client/src/utils/previewFileActions.ts`、[`app/src/infrastructure/http/handlers/memory-handlers.ts`](../../app/src/infrastructure/http/handlers/memory-handlers.ts) 的 `handleFileStream` | 带鉴权 blob 下载；`/api/file/stream` 支持 Range；预览统一走该路由 | 复用不新增文件流；确保 PDF 大文件/取消/清理行为与现有鉴权/白名单一致 |

### 2.2 当前最值得修的隐藏问题（对现有功能）

1. **同步整读 & 无资源闸门**：`PDFTool.executeOrganize` 对所有输入 `readFileSync` 并在 `pdfPageOperations` 中同时持有多个 buffer；大 PDF/批量合并会阻塞事件循环并可能内存峰值过高；`executeSplit` 对每份拆分重复输出读写，缺少整体失败回滚。
2. **直接写最终文件、非原子**：`writeFileSync(outFile, resultBuffer)` 没有临时文件 + rename；进程异常/写失败会留下损坏/半成品；split 多文件写一部分后失败会留下部分结果；输出如果已存在（非源文件）会直接覆盖，没有冲突策略。
3. **交互对象保真未验证/未处理**：`pdf-lib` `copyPages` 对 AcroForm 字段/注释/书签/链接的保留与孤儿清理需要 fixture 测试；参考实现对含表单文档拆分/删页会显式保留表单并清理孤儿字段；Liri 需补齐或明确标注受限行为，避免“操作后表单失效/孤立字段残留”。
4. **校验/上限不完整**：已有 `assertPageRange`、`parsePdfPageSelection`，但输出页数、合并输入数/总页数、文件大小、重复页/空范围、超大页数导致 OOM 的预检与上限需要统一；输入在变更前一次性校验，避免中途失败。
5. **OCR/渲染预检与取消不足**：`PdfExtractTool` 对语言/OCR worker 可用性、页级取消/进度的处理可加强；OCR DPI 默认 150（参考用 300）需基于 Liri 中文/英文 fixture 验证精度/耗时后调整；重复初始化/重复 OCR 已有文本页成本可优化；临时目录失败路径需逐条覆盖。
6. **预览请求不可取消/无 probe 缓存**：`PdfPreview` 的 load 虽用 `cancelled` 丢弃旧结果，但 `/api/file/stream` 请求本身未中止；文件切换/关闭仍消耗流量/解码；Office 文件切换重复读取；可加 `AbortController` + 轻量非敏感 probe 缓存。
7. **错误与测试**：`PDFTool` 失败多返回字符串，缺少结构化可测错误分类/输出验证；现有测试覆盖页面操作/编辑/提取，但缺“加密/损坏/表单/批注/大文件/取消/半写/并发/覆盖冲突”语料与回归门禁；可参考其 fixture/集成测试思路建立语料库。

---

## 3. 目标与非目标

### 3.1 目标

1. **提升现有 PDF 功能的可靠性与正确性**：任何现有 PDF 操作不因大文件/异常/中断留下半成品、不静默覆盖/破坏源文件、不丢交互对象或产生不可解析输出。
2. **提升性能与资源可控性**：避免同步全量读取阻塞、无界并发与内存爆炸；长操作可取消/可观测/可清理；预览切换不浪费请求与资源。
3. **提升用户体验与可诊断性**：预检尽早报出明确原因（加密/损坏/范围/大小/OCR 语言不可用/依赖缺失）；失败不伪装成功；错误文案/日志/告警可定位，测试可回归。
4. **收敛现有实现**：复用单一范围解析/渲染/抽取/转换/路径/日志/错误底座；不新增第二套解析器、第二套 worker、第二套文件流。

### 3.2 非目标/明确不做（本次不迁移参考功能）

| 不做 | 说明 |
|---|---|
| 不迁移 Stirling-PDF 的 57 个工具/工具箱/多工具栏/自动化流水线 | 用户需要优化现有功能，不是功能迁移；`/office/pdf` 巨型工具目录不建 |
| 不新建 `packages/office-pdf` / `app/src/modules/pdf` / `/v1/pdf/*` 大 API / 新 tool pack | 保持最新拆分架构：底层 `infra/media`、AI 适配 `tool-office`/`tool-media`、现有 `app/src/modules/doc` handlers；不增加拆分/包体负担 |
| 不实现签名/证书/时间戳、表单设计器、真脱敏、PDF/A、无障碍、PDF 文本编辑、独立压缩/批处理工具箱等新功能 | 这些是独立能力，不在“优化现有 PDF 功能”范围；若未来提出，另立专项并按参考实现原则（安全/验证/能力探测）评估 |
| 不新增第三方依赖/sidecar | 本方案优化只使用现有 `pdf-lib`/`pdfjs`/`sharp`/`pdftoppm`/LibreOffice/EasyOCR 等；不引入 qpdf/ghostscript/新渲染栈 |
| 不改变现有 wire 工具名/参数语义/输出基本结构 | `pdf`、`media_pdf_extract`、`document_render`、`file_convert` 保持兼容；只增加必要且可选的内部/参数行为与错误可读性，不破坏已有技能/测试 |
| 不复制参考仓库代码/资源/品牌 | 仅学习方法与边界 |

### 3.3 反目标

- 用“新增功能数量”替代现有链路的稳定性修复；
- 为优化引入第二个 PDF 解析/渲染/转换实现；
- 大文件优化只加一个截断上限却不给出可操作错误/分块/取消能力；
- 输出先写最终文件、或失败后留下 temp/半成品；
- 为兼容表单/注释而默默改变页序/页面内容；
- 预检缓存把密码/加密内容/用户敏感信息写入磁盘或日志。

---

## 4. 优化工作项与实施阶段

### Phase 0：基线、语料与测量（先做，不改变行为）

1. **建立 PDF fixture 语料库**（测试数据目录，可用 pdf-lib/现有 PDF 生成，配置样本也包含大文件/中文/扫描页）：
   - 正常多页 PDF（含中文/英文/表格/图片）；
   - 加密 PDF（正确/错误密码）、损坏 PDF、0 页/非法 PDF、扫描件/无文本层 PDF；
   - 含 AcroForm 字段、注释/链接、书签/目录的 PDF；
   - 多文件合并集（顺序/重复/损坏/中文名）、特殊文件名（空格/中文/引号/路径分隔符）；
   - 大文件/多页压力样本（如 18MB 既有 PDF 规模，100+ 页）用于上限与内存/耗时基线。
2. 对现有 6 条链路（预览/生成/页操作/OCR 抽取/转换/导出打印）记录基线：单元测试现状、典型耗时/内存、失败场景、输出是否可再解析；形成 `dev_docs` 或测试报告中的基线读数（不写入业务代码）。
3. 明确统一常量/阈值放置位置（建议放现有 `packages/infra/src/constants/mediaLimits.ts` 或新增 PDF 专用常量模块，避免散落魔法数字），先记录候选值再通过测试/基准确定。

**验收**：新增 fixture 可被现有测试/pipeline 消费；基线测试可稳定复现（不依赖真实用户文件）；不引入硬编码生产 Mock。

### Phase 1：现有 PDF 运行时与页面操作硬化（P0/P1）

> 主要涉及：[`packages/tool-office/src/tool-office/PDFTool.ts`](../../packages/tool-office/src/tool-office/PDFTool.ts)、[`packages/infra/src/media/doc/pdfPageOperations.ts`](../../packages/infra/src/media/doc/pdfPageOperations.ts)、[`packages/infra/src/media/pdf/PdfPageSelection.ts`](../../packages/infra/src/media/pdf/PdfPageSelection.ts)、[`packages/tool-office/src/tool-office/pdfToOffice.ts`](../../packages/tool-office/src/tool-office/pdfToOffice.ts)。

1. **统一 PDF 操作运行时（小模块，不强造大包）**：
   - 新增/抽取工具侧共享模块（如 `packages/tool-office/src/tool-office/PDFOperationRunner.ts`，如增长则拆子模块，满足 R04-001）负责：输入路径存在/可读/大小检查、页数/范围预检、异步读取（避免热路径 `readFileSync` 整文件阻塞）、并发队列/信号量、临时输出 staging、原子发布（temp + rename）、失败清理、输出解析验证（页数/可读性）。
   - 资源阈值参考 Stirling 分级思想并结合 Node 实际：小文件内存处理、大文件按上限拒绝/走更轻路径（如仅 pdfjs 提取/预览而非页操作），禁止无界整文件多份复制；并发度用统一常量/信号量，与渲染队列协同，不各自 Promise.all 无界并发。
2. **输出覆盖与多文件事务语义**：
   - 默认不覆盖已存在的非源输出：自动生成唯一名（或明确冲突错误，二选一需测试锁定；建议保持工具易用：唯一后缀 `-1/-2` 并在结果中返回实际文件名；若用户明确 `filename` 与已有文件冲突则返回结构化冲突或遵循现有语义？实施前在测试中锁定规则，禁止静默覆盖源文件）。
   - split：先在 staging 临时目录生成全部 parts，全部成功并验证后再发布；任何一步失败删除 staging、不留下部分文件；对外返回的文件列表/页数准确。
   - 所有输出写入失败/校验失败时清理临时文件并保留原始文件。
3. **页面操作语义与交互对象**：
   - 先验证全部输入/页码/上限再执行任何写操作；限制总输出页数/输入数量/总大小；重复页/越界/空页集/全删的报错一致走结构化 `PdfPageOperationError`。
   - 用 fixture 验证 merge/split/extract/delete/reorder/rotate/crop/insert 对 AcroForm/批注/链接/书签的影响；补齐可保留的交互对象与孤儿表单字段清理（至少不要在删页/拆页后留下指向不存在页面的孤儿字段；无法保真的对象在结果/文档中明确标注，不静默破坏）。优先在 `pdfPageOperations.ts` 原语层修复并测试，`PDFTool` 只负责传参与输出。
   - `merge` 输入排序/元数据读取失败不影响主体合并；如某输入损坏在预检阶段明确失败，不产生半成品。
4. **PDF 生成/转换/导出的共用输出路径**：
   - `generate` 与导出/打印切页复用同一 `PDFOperationRunner` 的原子写/校验/失败清理（不重复实现）；大内容/大文件拒绝或上限处理一致；生成输出可再解析验证（页数/非空）。
   - 保持字体嵌入/子集化与现有内容质量不变；仅优化 IO/清理/错误。

**验收**：
- 新测试覆盖：大文件/页数上限、并发限流、读取失败、加密/损坏、输出原子性（模拟写失败无半成品）、覆盖保护、split 全成或全无、表单/批注/书签 fixture 断言、空/重复/越界页、特殊文件名；
- 一个 100+ 页/大体积样本在基线阈值内完成或明确快速失败；无同步 `readFileSync` 输入路径（除小配置/字体等确认项）；
- 既有 `PDFTool.test.ts`/`PDFTool.pages.test.ts`/`PDFTool.edit.test.ts`/`pdfPageOperations.test.ts` 全部通过；`pdfToOffice`/`FileConvertTool` 不回归；
- 不改变既有 wire 输出字段与 action 语义（除新增错误/实际文件名等兼容扩展）。

### Phase 2：OCR/抽取/渲染/转换现有链路优化（P1）

> 主要涉及：[`PdfExtractTool.ts`](../../packages/tool-media/src/tool-media/PdfExtractTool.ts)、[`PdfPageExtractor.ts`](../../packages/infra/src/media/pdf/PdfPageExtractor.ts)、[`renderService.ts`](../../packages/infra/src/media/doc/renderService.ts)、[`PdfTextLayer.ts`](../../packages/infra/src/media/pdf/PdfTextLayer.ts)、[`pdfToOffice.ts`](../../packages/tool-office/src/tool-office/pdfToOffice.ts)。

1. **OCR/抽取预检与策略**：
   - 在渲染/逐页 OCR 前一次性检查输入可读/加密/页数/页范围/DPI/格式/语言列表，并检查本地 OCR 可用性与已安装语言；不可用/非法语言立即返回清晰错误（保留现有 `mode=auto/text/ocr/vision/render` 与 `allowCloudUpload` 审批语义）。
   - OCR DPI：以中文/英文扫描 fixture 做精度-耗时基准，评估将 OCR 默认 DPI 从 150 提到推荐值（参考 300 是 Tesseract 建议；EasyOCR 需实测）或按模式设默认；优先保持现有默认兼容或通过明确参数/配置控制，避免无依据加剧耗时。
   - **已有文本页策略**：明确 `auto` 仅稀疏页 OCR（现有）；对 `mode=ocr` 评估“已有文本是否跳过”并显式化参数/结果说明，避免重复 OCR 耗时（不静默改变旧行为，必要时新增可选参数）。
   - OCR worker/引擎复用与错误可读：一次性获取 guard/实例，不在页循环重复初始化；保留页级 warning/失败归因；将 OCR 失败与“无文本”区分开。
2. **长操作取消/进度/资源**：
   - 页循环/渲染/OCR 每页检查 `AbortSignal`（若 tool context 无 signal，则以协作式取消/超时/页数预算先实现可中断点）；失败/取消/超时立即清理本页 temp 与工作目录（所有 `try/finally` 路径）。
   - 页面渲染复用 `withRenderQueueSlot`/受限渲染并发，不新增无界并发；临时目录 TTL 与任务完成清理统一；大文件/大页数预检拒绝或分段处理。
3. **转换/导出链路**：
   - PDF→Office/Markdown 继续 fail-closed（无文本层扫描件明确提示先 OCR，不伪造成功）；输出走原子写与再解析验证；转换临时目录/OfficeCLI/LibreOffice 调用失败清理一致。
   - Office→PDF 导出/打印切片复用 Phase 1 runner；打印视图客户端处理失败/取消/URL 回收（现有测试保持）。
   - 保持现有能力/限制说明与返回警告；不增加 Stirling 的新转换格式。

**验收**：
- OCR fixture 精度/耗时基准报告；语言不可用/加密/损坏/无文本页/扫描页/大页数测试；取消/超时后无残留 temp 和 worker 泄漏；
- `PdfExtractTool` 现有模式与审批（`allowCloudUpload`）回归；`DocumentRenderTool`/`renderService` 页数/DPI/格式回归；
- 转换/导出/打印相关测试（`pdfToOffice.test.ts`、`documentConverterConvergence.test.ts`、`PDFTool`、`OfficePrintView.test.tsx` 等）通过，输出校验与原子清理有测试。

### Phase 3：预览/客户端体验、缓存与可观测（P1/P2）

> 主要涉及：[`PdfPreview.tsx`](../../client/src/components/ChatArea/PdfPreview.tsx)、[`FilePreviewContent.tsx`](../../client/src/components/ChatArea/FilePreviewContent.tsx)、[`OfficeDocPage.tsx`](../../client/src/components/views/office/OfficeDocPage.tsx)、[`CenterPanel.tsx`](../../client/src/components/views/office/CenterPanel.tsx)、[`officeApi.ts`](../../client/src/services/officeApi.ts)、[`officeDownload.ts`](../../client/src/components/views/office/officeDownload.ts)。

1. **PDF 预览请求/资源生命周期优化**：
   - `PdfPreview` 加载 Blob 时使用 `AbortController` + `http.get(..., { responseType: "blob", signal })`，文件切换/卸载立即取消在途请求并释放旧文档/worker（保持刚修复的 `?worker` 方案不回退）；避免旧请求/旧渲染覆盖当前文件。
   - 渲染/文本层/搜索/大纲在卸载或切换时的取消与 cleanup 审查（worker/doc 销毁、textLayer 清空、rAF 清理）；为页面选择/缩放重绘补取消/竞态测试。
2. **轻量 PDF probe 缓存（学 `pdfProbeCache` 原则）**：
   - 在现有 office 文件/预览状态中缓存非敏感探测结果（页数、是否需要密码/是否可解码等），键为受管文件 `path + size + mtime`；size/mtime/文件切换立即失效；加密/含密码结果不落缓存；缓存查询失败/超时不影响打开。
   - 具体是否需要后端探测接口由现有能力决定：若前端 pdfjs 已加载可复用首次加载结果；不新增独立数据库/IndexedDB 大工程，优先内存/现有 store 缓存（避免过度设计）。
3. **统一错误/预检/取消交互**：
   - 参考 `useToolOperation`/`failureReporting` 的集中化思路：抽取小型共享 PDF 客户端 helper（预检/错误映射/取消/失败日志脱敏），避免 `PdfPreview`、下载、导出/打印各自一套文案与异常处理；失败提示保留后端可读原因；日志/上报不携带敏感文件名/路径（遵循现有 logger 规则，不新造上报通道）。
   - 现有 PDF 预览工具栏/导出/打印入口保留；不新增 `/office/pdf` 工具箱或 57 工具目录。若未来要在现有预览上暴露已有 `pdf` 页操作，另按现有交互评审单独立项。
4. **可观测与测试**：
   - 现有 PDF 相关操作日志补充耗时/大小/页数/操作/错误码（不记录正文/密码），复用现有 Logger/审计机制；不引入新日志框架。
   - 客户端测试：AbortController 取消加载、文件切换不串数据、worker/doc 清理、缓存失效、错误展示；保持 `pdfPreviewRetry.test.tsx`/`themes/i18n` 等门禁通过。

**验收**：
- 预览旧请求/旧渲染不覆盖新文件；卸载后无在途 fetch/worker/定时器泄漏；缓存按 size/mtime 失效且不缓存加密敏感信息；
- 客户端相关测试、typecheck、ESLint、i18n check 通过；现有预览/下载/打印测试不回归；
- 无新增 AI 工具/路由/大页面/依赖。

---

## 5. 具体代码影响与复用边界（实施清单）

| 位置 | 动作 | 说明 |
|---|---|---|
| `packages/infra/src/media/doc/pdfPageOperations.ts` | 修改 | 补页数/输出上限、交互对象保真/孤儿字段处理（先测试锁定行为）、保持现有错误码/导出兼容；不重写已有原语 |
| 新建 `packages/infra/src/media/doc/pdfOperationRuntime.ts`（或等价职责模块） | 新建 | 异步输入读取、大小/页数上限、并发信号量、临时/原子写/输出校验、失败清理等共享运行时；避免放 `utils` 垃圾桶 |
| `packages/infra/src/constants/mediaLimits.ts` | 扩充 | 集中 PDF 操作大小/页数/并发/超时/DPI 等阈值；已有渲染限制继续复用 |
| `packages/tool-office/src/tool-office/PDFTool.ts` | 修改/瘦身 | 改用运行时 helper、预检/原子输出/错误分类；如接近 2000 行限制，抽取 `pdfOperationRunner.ts`/`pdfGeneration.ts` 等职责文件（同包内，不建新包）；保持 action/wire 兼容 |
| `packages/tool-office/src/tool-office/pdfToOffice.ts`、`FileConvertTool.ts`、`PdfConverter.ts` | 小改 | 预检/输出原子写/校验/清理/错误透传；保持 fail-closed 与格式诚实说明 |
| `packages/tool-media/src/tool-media/PdfExtractTool.ts`、`DocumentRenderTool.ts` | 修改 | OCR 语言/引擎预检、取消/进度、DPI 基准、temp 清理、错误/告警清晰；保持模式与审批边界 |
| `packages/infra/src/media/pdf/PdfPageExtractor.ts`、`PdfTextLayer.ts`、`media/doc/renderService.ts` | 小改 | 复用队列/TTL/取消/读取限制；唯一 pdfjs 运行时不变，不新增第二套解析 |
| `app/src/modules/doc/api/officeHandlers.ts`（仅导出/打印路径） | 小改或只调用共享 helper | 不新增 PDF 路由；打印/导出页切片复用 Phase 1 helper；不向 1954 行文件增大量逻辑（必要时抽取 helper 文件） |
| `client/src/components/ChatArea/PdfPreview.tsx` | 修改 | 取消在途 fetch、切换/卸载清理、probe 缓存轻量接入、错误/加载态与现有 worker 方案保持 |
| `client/src/components/views/office/OfficeDocPage.tsx`、`CenterPanel.tsx`、`officeApi.ts`、`officeStore` | 小改 | 文件切换/预览失败/预检缓存/下载错误一致；不新增页面/路由/工具目录 |
| 测试：`app/tests/tools/PDFTool*.test.ts`、`app/tests/infra/pdfPageOperations.test.ts`、`app/tests/tools/pdfExtractModes.test.ts`、`app/tests/tools/pdfToOffice.test.ts`、`app/tests/infra/pdfRenderTempCleanup.test.ts`、`client/.../pdfPreviewRetry.test.tsx` 等 | 扩展 + 新增 | 增加 PDF fixture 语料、原子/清理/表单/批注/上限/取消/缓存/错误测试；不删除/弱化现有断言 |
| `packages/office-doc` / `office-mail` / `office-calendar` / `packages/office` | 不动（除非导出/打印 helper 从 office-doc 复用） | 不破坏拆分后的边界；不向旧包加 PDF 代码 |

**复用约束**：单页范围解析唯一使用 `parsePdfPageSelection`；pdfjs 唯一加载入口保持 `infra/media/pdf`；渲染唯一入口 `renderService`/`PdfPageExtractor`；文件流唯一 `/api/file/stream`；不引入新 sidecar/库；新增文件遵守 R04/R06 命名与职责，单文件不超过既有行数门禁。

---

## 6. 测试、验收与度量

### 6.1 测试矩阵

| 类别 | 必须覆盖 |
|---|---|
| 单元/原语 | 页范围（空/重复/越界/全删/上限/顺序）、输出页数/大小上限、错误码、交互对象保留/孤儿字段清理、原子写成功/失败回滚、split 全成或全无、合并输入排序/损坏处理 |
| 运行时/并发 | 大文件阈值分支、并发闸门、异步读取不阻塞事件循环（以可测 hook/计时断言）、取消/超时释放、临时文件清理、输出冲突策略 |
| OCR/抽取/渲染/转换 | 语言不可用/无文本/扫描/加密/损坏/大页数、DPI 与耗时基准、页级取消/告警、渲染队列/TTL、转换 fail-closed 与输出校验 |
| 预览/客户端 | 请求取消与卸载清理、切换文件竞态不串结果、worker/doc 销毁、probe 缓存命中/失效/不缓存加密、错误文案与 i18n |
| 安全/回归 | 源文件不被改写、路径越界/特殊文件名、日志不泄露敏感信息、现有 wire action/输出兼容、现有全部 PDF/office 测试 |

### 6.2 门禁与验收命令

- 后端/包：`app` 下 `typecheck`、`lint:arch`、`lint:infra`、`lint:size`、`lint:health`、`check:circular`；相关 `bun test`（PDFTool/pages/edit、pdfPageOperations、pdfExtractModes、pdfToOffice、render temp cleanup、documentConverterConvergence 等）。
- 客户端：`test`（至少 `pdfPreviewRetry`、`pdfPreviewWidth`、`filePreviewOffice`、`CenterPanel`、`OfficePrintView`、`views`）、`typecheck`、ESLint、`i18n:check`。
- 性能/资源：固定 fixture 基线（大 PDF、多页、OCR）记录耗时/峰值内存/输出大小；新增上限/取消测试；结果写入方案验收记录，不以单次偶然耗时作为硬门禁。
- 每阶段完成标准：新增行为有测试与错误路径；失败不产出半成品；既有功能契约不变；架构/健康门禁不恶化；变更仅提交实际修改文件。

---

## 7. 风险与保留的边界决策

### 7.1 主要风险

1. **pdf-lib 对表单/注释/书签的保真能力有限**：先以 fixture 测出真实行为再决定修复范围；不能在不能保真时静默破坏。无法在 pdf-lib 内可靠保留的部分，输出明确告警/限制说明；是否引入更强引擎属于后续独立评估，不在本方案偷偷引入依赖。
2. **阈值/并发调参**：过大仍可能 OOM，过小会误伤正常文档；通过 fixture 基准和现有真实样本定阈值，集中常量，错误明确；大文件走“拒绝并提示”优于崩溃。
3. **OCR 行为变更风险**：DPI/已有文本策略会影响耗时/结果；先用基准/可选参数，不盲目改默认；本地 OCR 与云端审批边界不变。
4. **输出命名/覆盖语义兼容**：改变覆盖行为可能影响既有用户/测试；先用测试锁定“源文件绝不覆盖；既有非源输出默认不静默覆盖或生成唯一名”的规则，并同步工具输出与文档说明。
5. **预览缓存一致性**：文件外部变更时 `size/mtime` 必须触发失效；加密/密码永不缓存；缓存失败不阻断主流程。
6. **范围漂移**：优化过程中容易顺手加新功能/新工具/新 UI；以本方案 §3.2 非目标与评审清单约束，新能力另立提案。

### 7.2 沿用已确认的边界决策（2026-12-31）

- 默认**不捆绑新 sidecar**；本优化方案也不引入 qpdf/Ghostscript 等新依赖（仅复用现有依赖）。
- 证书签名/时间戳、PDF 文本编辑、完整批注协作、独立 PDF 工具包/裁剪特性均**不在本方案范围**；如未来需要，按参考仓库的安全/验证原则单独立项（默认关闭、显式配置、不伪造安全语义等既定决策继续有效）。
- 不在旧 `@openliri/office` 单体与超长 `officeHandlers.ts` 中新增逻辑；新 helper 放现有职责包/文件的合适位置，遵守拆分后的边界。

---

## 8. 参考依据

- 参考实现：`E:\PY\Documents\CODES\REF\BA_REF\Stirling-PDF-main\Stirling-PDF-main` 中 `app/common/.../CustomPDFDocumentFactory.java`、`TempFileManager.java`、`FormUtils.java`、`GeneralUtils.java`、`MergeController.java`、`SplitPDFController.java`、`RearrangePagesPDFController.java`、`CompressController.java`、`OCRController.java`、`RedactExecuteService.java`、`TextRedactionService.java`、`ManualRedactionService.java`、`JobController.java`、`frontend/src/editor/core/services/pdfProbeCache.ts`、`hooks/tools/shared/useToolOperation.ts`、`failureReporting.ts` 等。
- 本轮 Liri 代码核对：`HEAD`（2026-12-31）下 `packages/infra/src/media/doc/pdfPageOperations.ts`、`packages/infra/src/media/pdf/*`、`packages/infra/src/media/doc/renderService.ts`、`packages/tool-office/src/tool-office/PDFTool.ts`、`pdfToOffice.ts`、`FileConvertTool.ts`、`packages/tool-media/src/tool-media/PdfExtractTool.ts`、`DocumentRenderTool.ts`、`app/src/modules/doc/api/officeHandlers.ts`、`app/src/entrypoints/officeRouteFacades.ts`、`client/src/components/ChatArea/PdfPreview.tsx`、`FilePreviewContent.tsx`、`client/src/components/views/office/{OfficeDocPage,CenterPanel,OfficePrintView}.tsx`、`client/src/services/officeApi.ts`。
- 本方案不含业务代码改动；后续按 Phase/切片拆 issue 推进，遵循 `AGENTS.md` 与 `.trae/rules/` 门禁与总结模板。
