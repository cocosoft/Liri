# PDF / 图文混排文档读取与 OCR 方案

> **状态**：🟢 **已落地（2026-12-13 实施，2026-12-16 复核订正）** —— `doc_inspect`、抽取器下沉 `packages/infra/src/media/doc/`、`file_read` 纠偏等已实施；本机真机读数与期间修复见 §9；`app/tests/tools/docInspect.test.ts` 21 pass。原「草案 v2/未开始编码」为陈旧状态。
> **触发**：会话 `session_mxl03n6qe60e9a2e90` 中用户提出的质疑
> **证据基线**：该会话 checkpoint 快照（2026-12-13 14:57）、本机 `app.db`、相关源码
> **原则**：复用现有工具与治理体系（CS01）；拦截属安全兜底，不放宽（CD07）

---

## 0 v1 → v2 的事实修正（重要）

v1 草案假设「Liri 没有 PDF 的 OCR/视觉能力」，**这个假设是错的**。复核源码后确认：

| 能力 | 现状 | 证据 |
|---|---|---|
| PDF 多模式抽取 | **已实现** `mode: auto / text / ocr / vision / render` | `packages/tool-media/src/tool-media/PdfExtractTool.ts:55` |
| 稀疏页自动落 OCR | **已实现** `isSparseTextPage` + `auto` | 同上（`auto` 语义见 216-225 行工具描述） |
| 本地 OCR | **已实现** `ocr = local EasyOCR (no data leaves the machine)` | 同上 |
| 云端视觉 | **已实现** `vision`，且必须显式 `allowCloudUpload=true` | 同上（248 行附近） |
| 页面渲染 | **已实现** `render`（只出页面图） | 同上 |
| 逐页结构 | **已实现** blocks / tables / 置信度 / 字符预算截断 | `renderPagesAsText`、`applyCharBudget` 及其单测 |
| DOCX / XLSX 文本层抽取 | **已实现**（knowledge 摄取链） | `packages/knowledge/.../extractors/DocxExtractor.ts`、`XlsxExtractor.ts` |
| OFD | **无**（全仓 0 命中） | 全仓 grep `.ofd` / `\bofd\b` 无结果 |
| PPTX 专用抽取 | **无专用抽取器**，仅 `file_convert` 走转换 | `packages/tool-office/.../FileConvertTool.ts` |

**结论**：用户看到的「自己写 py 抽文本 → 再 OCR 被拦」，不是能力缺失，而是 **能力存在但没被选用**：

- 250 次工具调用里 `media_pdf_extract` 调用次数为 **0**；实际用的是 `file_read`（67 次，纯文本通道）与 `bash`（72 次，跑现写脚本）。
- 因此问题重心从「新增工具」转为：**入口纠偏 + 能力可发现性 + 少数格式真缺（OFD / PPTX / WPS）**。

---

## 1 会话事实

### 1.1 读数

来源：`~/.pyapp/data/checkpoints/checkpoint-session_mxl03n6qe60e9a2e90-cp_mxlhrcg0cd2d8215.json`（332 消息 / 250 次工具调用）

| 维度 | 读数 |
|---|---|
| 工具调用 | `grep` 80、`bash` 72、`file_read` 67、`file_write` 11、`image_analysis` 3、`glob` 6、`tool_search` 8、其余 3 |
| **`media_pdf_extract`** | **0 次** |
| 失败分类 | `env_unavailable` 8、`not_found` 9、`tool_error` 8、`safety_blocked` 3、`sandbox_write_denied` 2 |
| PDF 结构 | 116 页：91 页有文本层、14 页低文本、11 页空/纯图 |
| 现写脚本 | `_pdf_scan.py`、`_pdf_dump.py`、`_pdf_probe_pages.py`、`_pdf_dump_stream.py`、`_pdf_probe_form.py`、`_pdf_extract_images.py`、`_ocr_local.py`、`_ocr_table.py`、`_ocr_records.py`、`_ocr_records2.py`、`_diag.py` |
| 产物落点 | `E:\PY\Documents\CODES\PY_APP\01_work\`（工作区，非受控输出目录） |

### 1.2 两次拦截的原文

**A — 沙箱写拒绝**

```
python 01_work\_pdf_scan.py "...白皮书.pdf" 01_work\_pdf_pages.json
→ PermissionError: [Errno 13] Permission denied: '01_work\_pdf_pages.json'
→ failureKind: sandbox_write_denied ；结果标注 ［sandbox_denied: write］
```

**B — Windows 低完整性自检**

```
bash → safety_blocked
文案：完整性标签自检未通过（...\01_work\_imgtest: 完整性标签为 Low）：低完整性
```

对应 `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts`：`integrity-low` / `control-plane` 属安全姿态拦截，`blocked = true` 时不允许降级 plain。

### 1.3 模型能力

| 模型 | `capabilities`（DB） |
|---|---|
| `deepseek-v4-flash` | `streaming` / `function_calling` / `context_caching` / `thinking` / **`vision`** |
| `deepseek-v4-pro` | 无 `vision` |

---

## 2 问题定性（四个缺陷）

| 编号 | 缺陷 | 表现 |
|---|---|---|
| **D1** | 读取通道选错 | 用 `file_read`（纯文本通道）读 PDF，不经视觉/OCR |
| **D2** | 能力可发现性不足 | 250 次调用里 `media_pdf_extract` 0 次；模型宁可写 py 也不选它 |
| **D3** | 自救路径被沙箱拦 | python 直写工作区 ⇒ `sandbox_write_denied`；`_imgtest` Low 完整性 ⇒ `safety_blocked` |
| **D4** | 少数格式真缺 | OFD 无支持；PPTX 无专用抽取；WPS 旧格式无解析 |

---

## 3 方案

### 3.1 P0-1 `file_read` 入口纠偏（针对 D1/D2）

- `file_read` 命中 `.pdf` / 图片 / OOXML 文档时，不按文本硬读；
- 返回可行动指引：PDF 用 `media_pdf_extract`（`mode=auto`），需要看图用 `media_pdf_extract{render}` + `media_ocr`，Office 文档用 `doc_inspect`（见 3.4）；
- 指引必须真能通过（INV-EC-A4）。

### 3.2 P0-2 让 `media_pdf_extract` 可被发现（针对 D2）

先查清为什么 0 次调用，再改：

1. 该工具是否在任务白名单/可见性裁剪中（`toolCategories` + 可见性报表）；
2. 工具描述与 `searchHint` 是否能在「读 PDF」语义下被 `tool_search` 命中；
3. 是否因默认 `mode=auto` 的超时/体积顾虑而避开（116 页 × 每页文本的返回体量）—— 若如此，需要一个「先扫描概览、再按页取」的两段式入口。

### 3.3 P0-3 阻断「写 py 自救」链路（针对 D3）

- 不放开沙箱写隔离与完整性自检（安全兜底）；
- 让核心链路所需的写入由**工具自身**完成（工具写受控输出目录，走既有 `file_write` 豁免），模型不必写 python；
- 拦截文案直接给出替代调用（`media_pdf_extract{render}` / `media_ocr`）。

### 3.4 P0-4 多格式统一入口：**基础能力**，不并入 office（已定稿：见 §8 D-1 / D-2）

**归属判断：放基础能力层，office 只保留编辑/生成/转换。**

| 维度 | 基础能力（`doc_inspect`） | Office 应用层（`office:*` / `file_convert`） |
|---|---|---|
| 职责 | 任意文档「快速扫描 → 判断能否直抽文字/图片」 | 编辑、生成、格式转换、模板/流水线 |
| 依赖 | 纯进程内解析，无外部进程 | officecli MCP（外部进程，可能未启动/不可用） |
| 可用性要求 | 用户上传即可用，必须常驻 | 按需启用 |
| 典型延迟 | 毫秒~秒级（只读头部与文本层） | 启动十余秒 |
| 失败影响 | 读不了 → 明确报「不支持/需转换」 | 不可用 → 相关功能降级 |

理由：officecli 是外部 MCP 进程，不能作为「任意上传文件的第一跳」；否则 PDF/OFD 这类与 Office 无关的格式也会被 Office 依赖拖住。

**统一入口设计：`doc_inspect`（只读）**

```
输入：filePath, { pages?, probeBytes? }
输出：{
  format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'ofd' | 'wps' | 'unrecognized',
  container: 'ooxml' | 'pdf' | 'ofd' | 'binary',
  pages?: number,
  textCoverage: 'full' | 'partial' | 'none',
  needsOcrPages?: number[],
  images?: number,
  engines: { textLayer: boolean, localOcr: boolean, vision: boolean },
  recommend: 'text' | 'ocr' | 'vision' | 'render+ocr' | 'convert-first'
}
```

> 实现口径（2026-12-13，第 5 步）：`format` 的「无法识别」取 **`unrecognized`** 而非 `unknown` ——
> 后者是已登记的**状态机词汇**（`TaskRun` 终态），写进新文件会被 `lint:state-ratchet` 判为
> 未报备的状态字面量；文档格式不是状态，不该去污染状态词汇基线。

格式路由与复用（CS01，不另造）：

| 格式 | 现成能力 | 处置 |
|---|---|---|
| PDF | `infra/media/PdfPageExtractor` + `media_pdf_extract` | 直接复用，`doc_inspect` 只做概览与建议 |
| DOCX / XLSX | knowledge `DocxExtractor` / `XlsxExtractor` | **下沉**到基础层（见风险 R1），工具面暴露 |
| PPTX | 无专用抽取器（zip + `ppt/slides/slideN.xml` 可直接取文本） | 新增 `PptxExtractor`（轻量，无外部依赖） |
| OFD | 无 | 新增 `OfdExtractor`（OFD = zip + XML 版式，可抽文本层）；扫描型 OFD 需先确认可渲染再走 OCR |
| WPS（`.wps` 二进制） | 无 | 不直抽，`recommend: 'convert-first'`（交 officecli 转 docx） |
| 扫描件（任意格式） | `media_pdf_extract{ocr|vision}`、`media_ocr` | 复用；OCR 引擎与视觉判定仍读 DB |

### 3.5 治理与门禁同步（缺一即 CI 红）

| 事项 | 位置 |
|---|---|
| 风险/只读/副作用 | `app/src/tools/moduleToolGovernance.ts`（新增 `doc_inspect`，read） |
| 名称常量 / 副作用表 | `TOOL_NAME_CONSTANTS`、`TOOL_EFFECTS` |
| 出参契约 | 各工具 `outputJsonSchema` |
| 国际化 | `params` / `descriptions`（`en-US` 同步） |
| 治理矩阵 | `bun run gen:tool-governance` |
| 风险门禁 | `bun run lint:tool-risk`（运行期治理表逐项解析可达） |

> **订正（2026-12-13，第 6 步实测）**：本表原列 `media_ocr`（read）与 `media_pdf_render`（write）
> 两条治理项，但仓库里**并无这两个工具**（`media_ocr` 只是本方案的设想名；`media_pdf_render`
> 未实现，页面渲染已由 `media_pdf_extract{mode=render}` 覆盖）。给不存在的工具建治理行会产出
> 「幽灵矩阵项」，故本期只登记 `doc_inspect`。若后续真要新增这两个工具，再按本表同步。
> 另：`media_*` 族**不在** `TOOL_NAME_CONSTANTS` / `TOOL_EFFECTS`（二者只覆盖内建工具），
> 模块工具的治理事实源就是 `moduleToolGovernance.ts`，不要重复登记。

### 3.6 明确不做

- 不放宽 Windows 低完整性自检、不给目录开后门；
- 不把「读文件」能力并入 office/MCP 依赖链；
- 不在代码里按模型名硬编码视觉能力（读 `capabilities`）；
- 不保留 py 脚本自救作为核心链路。

---

## 4 验收标准

| 层 | 标准 |
|---|---|
| 单测 | `doc_inspect` 六格式路由；`textCoverage` 判定；`recommend` 与引擎可用性组合；`file_read` 纠偏文案可执行 |
| 门禁 | `lint:tool-risk` 新增项解析可达、违规 0；治理矩阵 gap 0；`bun run ci` 全绿 |
| 真机 | 同一份 116 页 PDF：一次 `doc_inspect` 得到 116 页概览 + 11 页 `needsOcr`；`media_pdf_extract{auto}` 直出全部页文本；全程 0 次 `sandbox_write_denied`、0 个现写 py |

---

## 5 待确认（会改变方案形状）

1. ~~**统一入口形态**~~ **已定**：新增 `doc_inspect`，`media_pdf_extract` 不改名（见 §8 D-1）。
2. ~~**抽取器下沉**~~ **已定**：下沉到 `packages/infra/src/media/doc/`，禁止 `tool-media → knowledge`（见 §8 D-2）。
3. ~~**格式优先级**~~ **已定**（第 4 步落地）：PDF / DOCX / XLSX / PPTX / OFD 均**本期支持**；WPS（`.wps/.et/.dps`）与旧版 OLE（`.doc/.ppt`）、OpenDocument 走 `convert-first`，不在进程内解析。
4. ~~**OCR 优先级**~~ **已定（保持现状，2026-12-13）**：**本机 OCR 优先、视觉兜底**。理由：`media_pdf_extract{mode:auto}` 默认不把页面图外传，云端视觉必须显式 `allowCloudUpload=true`（合规闸门已在第 3 步真机验证中生效）；`doc_inspect.recommend` 只在「局部页需识别且本机 OCR 不可达但已配置 vision 模型」时才建议 `vision`。
5. ~~**产物目录**~~ **已定（2026-12-13）**：OCR / 视觉的**中间渲染图**继续落 `resolveTempDir()`（用完即删，不污染用户目录）；将来若提供「把页面图保存下来」的能力（原计划的 `media_pdf_render`），按 `paths.md` 走 `resolveOutputDir()`（`~/.pyapp/output/`），**不用**工作区 `.liri/output/`（工作区目录属项目交付物，媒体中间产物不应混入）。
6. ~~**结构化程度**~~ **已定**（第 3 步落地）：先做「页级纯文本 + 页级 locators」，表格以 `tables[]` 附带返回；版面结构（阅读顺序/多栏重建）留作后续。

---

## 6 风险与未验证项

| 编号 | 内容 |
|---|---|
| R1 | `DocxExtractor` / `XlsxExtractor` 目前在 `packages/knowledge` 内，工具层直接引用会造成 tool → knowledge 反向依赖；需先确认依赖方向再决定「下沉到 infra」还是「抽独立包」 |
| R2 | `media_pdf_extract` 0 次调用的真实原因尚未验证（可见性裁剪 / 描述不可发现 / 体积顾虑），需按 3.2 逐项排查 |
| R3 | `_imgtest` 目录为何是 Low 完整性：代码侧只看到自检拒绝，未定位到「谁把它标成 Low」 |
| R4 | PPTX / OFD 的抽取实现难度与边界（OFD 版式、加密 OFD、扫描型 OFD 是否可渲染）未验证 |
| R5 | 会话证据来自 14:57 快照，不含更早事件流；失败计数以快照为准 |

---

## 7 影响面与回滚

- **影响面**：`packages/infra/media`（抽取器下沉）、`packages/tool-media`（`doc_inspect` / `media_ocr` / `media_pdf_render`）、`file_read`（PDF/文档分支）、`moduleToolGovernance`、生成物（矩阵 / i18n / 常量表）。
- **回滚**：`file_read` 纠偏、`doc_inspect`、新抽取器三者互相独立；`doc_inspect` 未进入主链路时可直接下线（撤销注册 + 治理表两项）。

---

## 8 决策记录（2026-12-13 定稿）

### D-1 统一入口：新增 `doc_inspect`，`media_pdf_extract` **不改名**

**决策**：新增只读工具 `doc_inspect` 作为任意文档的第一跳；`media_pdf_extract` 保持名称与 5 模式语义不变。

**理由**：

1. **改名是破坏性变更**：`media_pdf_extract` 已被工具名常量、权限治理表、单测、i18n 与用户既有调用引用，改名收益低于成本（CD05 精神：先不破坏既有入口）。
2. **职责不同，不应合并**：
   - `doc_inspect`：毫秒~秒级、只读、任意格式，只回答「这是什么、有多少页、文本覆盖够不够、建议走哪条通道」；
   - `media_pdf_extract`：PDF 深处理，逐页 blocks/tables、OCR/视觉/渲染，返回体量大。
   合并会让一个工具同时承担「概览契约」与「逐页内容契约」，破坏单一职责。
3. **两段式更符合真实使用**：先 `doc_inspect` 拿概览（116 页 / 11 页需 OCR），再按建议调用 `media_pdf_extract{mode:auto|ocr|vision|render}` 按页取内容，避免一次性灌入超大体量。
4. `doc_inspect.recommend` 直接产出可照抄的下一次调用（INV-EC-A4）。

**接口**（草案，字段与 §3.4 一致）：

```
doc_inspect(filePath, { pages?, probeBytes? })
→ { format, container, pages?, textCoverage, needsOcrPages?, images?, engines, recommend }
```

### D-2 包依赖方向：抽取器下沉到 `packages/infra/src/media/doc/`

**决策**：`DocxExtractor` / `XlsxExtractor` 从 `packages/knowledge` 迁入 `packages/infra/src/media/doc/`；knowledge 与 `tool-media` 均只依赖 infra。**禁止 `tool-media → knowledge`**。

**现状证据**：

| 事实 | 证据 |
|---|---|
| infra 已有 PDF 与图像依赖 | `packages/infra/package.json`：`pdfjs-dist`、`sharp`、`@napi-rs/canvas` |
| knowledge 自带格式解释器 | 同包 `dependencies`：`pdfjs-dist`、`mammoth`、`xlsx`（vendor tgz） |
| **PDF 已双轨** | `knowledge/ingestion/extractors/PdfExtractor.ts`（pdfjs）与 `infra/media/pdf/PdfPageExtractor.ts`（`child_process.exec` 外部工具） |
| tool-media 无自有依赖 | `packages/tool-media/package.json` 无 `dependencies`，只消费 workspace 包 |

**理由**：

1. **方向正确**：infra 的定位是「仅 infra 层与上层可依赖」，knowledge 与 tool-media 同属 app 层；让 tool-media 依赖 knowledge 会把知识库（向量/图谱/编译）整棵依赖树拉进媒体工具，语义与体积都不成立。
2. **消除双轨**：下沉时把 PDF 两套实现合并为 `infra/media/doc/PdfDocumentExtractor`（pdfjs 文本层 + 外部工具/渲染能力），对外只留一个入口；knowledge 的 `locators` 行区间能力作为可选输出保留。
3. **依赖增量可接受**：infra 需新增 `mammoth`、`xlsx`（均为纯 JS），与既有 `pdfjs-dist`/`sharp` 同量级。

**目标依赖图**：

```
infra/media/doc  ←  knowledge（摄取）
                 ←  tool-media（doc_inspect / media_pdf_extract）
                 ←  tool-office（file_convert 的文本层兜底）
```

**实施顺序**（每步独立可回滚）：

1. 在 `infra/media/doc/` 建 `types.ts` + 迁入 `DocxExtractor`、`XlsxExtractor`，并给 infra 加两个依赖；
2. `knowledge` 改为从 `@openliri/infra/media/doc` 导入，删除本地副本（原位置留 none，不做 re-export）；
3. 合并 PDF 双轨为 `PdfDocumentExtractor`，`knowledge` 与 `tool-media` 各自改指向；
4. 新增 `PptxExtractor`（zip + slide XML）与 `OfdExtractor`（zip + XML 版式）；
5. 在 `tool-media` 实现 `doc_inspect`（纯编排：格式识别 → 调 infra 抽取器 → 产出概览与 `recommend`）；
6. 治理表、常量表、i18n、矩阵、`lint:tool-risk` 同步；
7. `file_read` 纠偏（PDF/图片/OOXML 指向 `doc_inspect` 或 `media_pdf_extract`）。

**验收**：`lint:arch` 不得出现 `tool-media → knowledge` 边；`bun run ci` 全绿；六格式标本各返回正确 `format` / `textCoverage` / `recommend`。

---

## 9 验收读数（2026-12-13，真机本机）

**样本**：原会话同一份 `E:\PY\Desktop\临存\新型电网数字员工广州实践白皮书_广州供电局.pdf`（70MB / 116 页）。

| 读数 | 结果 | 说明 |
|---|---|---|
| `doc_inspect` | `status=success`，`format=pdf`，`pages=116`，`textCoverage=partial`，`recommend=ocr` | 一次调用直接给出概览，未写任何文件 |
| `needsOcrPages` | **33 页**：1,2,5,8,12,13,20,25,28,30,32,41,45,69,74,78,86,88,97,101,102,103,104,105,106,107,108,109,110,111,112,115,116 | 判据是 `isSparseTextPage`（与 `media_pdf_extract{mode=auto}` **同一把尺子**：字符数/页面面积密度），比原会话 ad-hoc 脚本的「字符数 < 120」更保守（原判 14 低文本 + 11 空 = 25 页）；差异属**判据口径**而非缺陷 |
| `media_pdf_extract{mode=text}` | 116 页 / 54,158 字符，一次取回，`truncated=false` | 与第 2 步真机读数（50,950 字符）同量级 |
| `media_pdf_extract{mode=auto}` | **失败**：`EPERM: operation not permitted, mkdir 'C:\Users\csdnc\.pyapp\temp\pdf-pages'` | 本机安全软件拦截**渲染临时目录**（OCR 引擎尚未被调用）。与用户观察到的「OCR 被环境拦截」同类；属宿主限制，非代码缺陷 |
| 现写 py | 本次验收 0 个 | 原会话遗留的 4 个脚本（`01_work/{extract_appendix,merge_intro,resize_emp,slice_table}.py`，时间戳 15:15–15:24）即本次要替代的对象 |
| 完整 chat 会话（`session_mxlsh9edf1ba5c9c62`） | **PASS** | bun 低完整性标签修复后重启（PID 15140）：`doc_inspect` → `media_pdf_extract{mode=auto}` 分 **6 段**读完 116 页（1-20 / 21-40 / 41-62 / 63-84 / 85-104 / 105-116，全部成功）；随后按 `needsOcrPages` 尝试 `mode=ocr, pages=101-107` ⇒ 如实 `env_unavailable`（本机未装 easyocr），未改道写脚本。全程 **0 次 bash / python 调用、0 个新增 .py、0 次 sandbox_write_denied**，52 秒完成并产出白皮书阅读笔记 |
| `sandbox_write_denied` 计数 | **0** | 同一次会话事件日志统计 |
| `media_pdf_extract{mode=ocr}`（本机 OCR 闭环） | `pages=101-102 → success, sources=text,ocr`；`pages=5 → tool_error「第 5 页 OCR 已执行但未识别到文字（该页可能是纯图形/空白页）」` | 装 `easyocr 1.7.2 + torch 2.15.0+cpu`（清华镜像）后本机 OCR **真的出字**（101/102 页 `source=ocr`）；第 5 页用 easyocr 直接跑也是 0 行（页面本身无字）⇒ 归因如实，不再谎报 `env_unavailable` |

**本机 OCR 闭环期间修掉的两个缺陷（`60a37a1de`）**：① 30s 默认超时会在 easyocr 首跑「Downloading detection model…」时打断，被上层判成 `env_unavailable`（把「模型还没下载完」误报成「本机不可用」）⇒ 新增 `L2_DEFAULT_TIMEOUT_MS = 300_000`（与 knowledge 侧 `PdfOcrExtractor.OCR_REQUEST_TIMEOUT_MS` 同源，正常调用仍是毫秒级返回）；② OCR **执行成功**但页面无文字被当成「引擎不可用」⇒ 区分 `ocrRanButEmpty`，文案改为「OCR 已执行但未识别到文字」（回归测试 `app/tests/tools/ocrAttribution.test.ts`）。

**验收期间修掉的缺陷**：① `doc_inspect` 在未注入变体层的调用方（脚本 / 嵌入）里会因 `isLocalOcrAvailable()` 抛错而整体失败（`变体矩阵标志位尚未注入即对 TOOL_SIDECAR_MEDIA 求值`）⇒ 已改为「诊断字段失败不拖垮主答案」（`94444bb84`）。② `cMapUrl` 传 `file://` 时 pdfjs 的 node 侧工厂把它当路径读 ⇒ `loadFont - translateFont failed`、该字体汉字丢失（同一样本实测 1 条告警 / 47,784 字符）⇒ 改传「正斜杠 + 结尾 /」的本机路径后 **0 条告警 / 47,788 字符**（`PdfTextLayer` 口径 48,523；`503571898`）。

**环境修复（非代码缺陷，2026-12-13）**：此前所有「bun 写盘 EPERM」的根因是 `bun.exe` 文件自带 `Mandatory Label\Low Mandatory Level` ⇒ bun 进程恒为 Low 完整性，写 Medium 对象一律被拒；`node.exe` 无此标签故正常。执行 `icacls <bun.exe> /setintegritylevel Medium` 后应用可正常写 `~/.pyapp`、渲染临时目录与仓库（台账记于 `dev_docs/error_repairs/预存错误与待处理问题.md`）。
