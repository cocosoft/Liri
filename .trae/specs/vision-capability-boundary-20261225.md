# 视觉能力域边界与解耦方案（Vision Capability Boundary）

| 项 | 内容 |
|---|---|
| 状态 | 已落地（2026-12-25） |
| 适用仓库 | Liri（`E:\PY\Documents\CODES\PY_APP`） |
| 规则 | `.trae/rules/architecture-compliance.md` **R49** |
| 守门测试 | `app/tests/tools/visionBoundary.test.ts`、`app/tests/tools/visionCapabilities.test.ts`、`app/tests/tools/visionWorkerProtocol.test.ts` |
| 关联文档 | `app/docs/核心模块/media-understanding.md`、`dev_docs/20261225/视觉模块评估与优化方案-20261225.md`（本机文档面，不入库） |

---

## 1. 裁定：视觉是什么

**视觉是「第一方、可插拔的能力域」（bundled capability pack），不是 Skill，也不下沉为 kernel/core 基础。**

| 选项 | 是否适合 | 理由 |
|---|---|---|
| **Skill** | ❌ | Skill 只是注入 LLM 上下文的提示词模板，不执行代码（`app/docs/插件系统/skills.md`）；视觉需要 sharp/ffmpeg/Python 模型/云端 Provider 的真实执行能力。Skill 最多承载「看图/验版式的工作流指引」。 |
| **kernel/core 基础** | ❌ | 内核只保留工具协议、权限审批、模型路由端口、事件日志等稳定契约。视觉依赖重（sharp、ffmpeg、Python、可选模型、云端 Key），失败面大；放进核心会让启动/发布被这些依赖绑住，违背松耦合目标。 |
| **第一方可插拔能力域** | ✅ | 默认随 Liri 分发、可由现有能力包开关启停；通过统一端口/服务被工具、浏览器、桌面等模块消费；第三方新的视觉引擎/Provider 再以插件 SDK 形式扩展。 |

## 2. 目标分层

```text
kernel/core 契约层
  ├─ Tool / ToolRegistry / 权限与风险档 / ToolUseContext
  ├─ AiRuntimePort / AiModelCatalogPort（模型路由与 provider 查询端口）
  └─ MediaPathPolicy / 临时目录 / 日志 / 错误端口
          ▲
          │ 仅依赖端口
infra 适配层（packages/infra/src/media/**）
  ├─ image/：ImageProcessor(sharp) / ImageFormatDetector / ImageSanitizationPolicy
  │          visionImageNormalizer / visionTokens / imageColorAnalysis
  ├─ ffmpeg/：FFmpegWrapper（ffmpeg/ffprobe 探测与 spawn 封装）
  ├─ video/：VideoProcessor（getInfo / extractFrames / trim / convert）
  └─ vision/：cloudVisionService（云端视觉唯一实现点）
              visionEngines（sharp/ffmpeg/ffprobe 能力探测）
          ▲
          │
视觉能力包（packages/tool-media + packages/tool-runtime + packages/tool-browser）
  ├─ ImageAnalysisTool / VideoAnalysisTool / PdfExtractTool / DocInspectTool
  ├─ mediaL2.ts（本地 L2 worker/侧车端口与失败归因）
  ├─ visionDiagnostics.ts（getVisionCapabilities 汇总诊断）
  ├─ tool-runtime：python/vision_worker.py + visionCapabilities.ts + sidecar
  └─ tool-browser/BrowserVisionTool（消费共享视觉入口）
          ▲
          │
app 组合根（app/src）
  ├─ builtinToolRegistry / ToolManagerUtils 注册工具
  ├─ toolCategories：能力包开关（现有 flag）
  └─ spiWiring / GenAI 端口装配
```

### 依赖方向（必须）

- 工具层只依赖 `infra/media/vision` 的共享服务与 `mediaL2` 端口，**不得 import 另一个工具类**；
- 云端视觉的模型路由、provider 专属模型名映射、SVG 栅格化、图片规范化、空描述守卫只在
  `packages/infra/src/media/vision/cloudVisionService.ts` 实现 **一份**；
- `visionAnalyze.ts` 仅保留既有公共 API 的薄转出（`analyzeImageBuffer`）；
- 视觉引擎（sharp/ffmpeg/ffprobe/Python 模型）是**可选外部依赖**：工具文件不得直接
  `import child_process` / `sharp`，必须经 infra/tool-runtime 适配器；缺失时业务返回
  `env_unavailable`，不得拖垮启动；
- Skill 只做提示词，不承载视觉执行逻辑。

## 3. 能力包开关（沿用现有，不新增第二套）

| 视觉工具 | 能力包 | flag |
|---|---|---|
| `image_analysis` | `media_image` | `TOOL_PACK_MEDIA_IMAGE` |
| `video_analysis` | `media_video` | `TOOL_PACK_MEDIA_VIDEO` |
| `browser_vision` | `desktop` | `TOOL_PACK_DESKTOP`（并受 `BROWSER` / 审批二次约束） |

关闭对应能力包后工具不再自动下发给模型（`isToolInDisabledCapabilityPack` 现有逻辑）。

## 4. 统一诊断（capabilities / diagnostics）

`getVisionCapabilities()`（`packages/tool-media/src/tool-media/visionDiagnostics.ts`，经
`@openliri/tool-media` 导出；模型可见入口 `image_analysis(action="diagnostics")`，无需
`inputPath`）只读汇总：

```ts
{
  engines: { sharp, ffmpeg, ffprobe },              // infra getLocalVisionEngines()
  worker: { reachable, pythonVersion, models: { name: { installed, installHint } },
            ffmpeg, ffprobe, samCheckpoint, error? }, // tool-runtime visionCapabilities.ts
  cloudVision: { configured, visionModel?, ocrModel?, error? }
}
```

`vision_worker.py` 新增 `capabilities` RPC：用 `importlib.util.find_spec` 轻量探测模型是否
安装（**不导入**重量级依赖），并报告 ffmpeg/ffprobe 与 SAM checkpoint 状态。

## 5. 执行清单（已落地）

- [x] `packages/infra/src/media/vision/cloudVisionService.ts`：统一文件/二进制两条云端视觉入口
- [x] `packages/infra/src/media/vision/visionEngines.ts` + `FFmpegWrapper.isProbeAvailable()`
- [x] `packages/tool-media/src/tool-media/mediaL2.ts`：L2 端口/失败归因从 ImageAnalysisTool 拆出
- [x] `ImageAnalysisTool` 委托共享服务；`VideoAnalysisTool`/`PdfExtractTool`/`DocInspectTool` 移除工具间依赖
- [x] `visionAnalyze.ts` 收敛为薄转出
- [x] `vision_worker.py` 新增 `capabilities`；`tool-runtime/visionCapabilities.ts` 探测
- [x] `visionDiagnostics.ts` 统一诊断 + 导出
- [x] 规则 R49 + 守门测试 + 文档同步
- [x] 真机/环境验证（见第 6 节）

## 6. 验证与边界

- 守门：`app/tests/tools/visionBoundary.test.ts` 锁定工具间不互相 import、云端视觉单实现点、
  工具不直接碰 child_process/sharp、能力包映射存在；
- 诊断：`app/tests/tools/visionCapabilities.test.ts` 验证汇总形状；
- worker：`app/tests/tools/visionWorkerProtocol.test.ts` 覆盖 `capabilities` RPC；
- worker 真机帧提取：`app/tests/tools/visionWorkerFrames.test.ts`（有 python+ffmpeg 时实际生成视频并调用 `extract_frames`，覆盖 FFmpeg 9 `-fps_mode vfr` 兼容）；
- 回归：视觉相关工具测试全量通过；
- 可选引擎（ffmpeg/ffprobe/Python 模型）按环境实际安装状态由 `getVisionCapabilities()` 如实报告，
  不在仓库内捆绑二进制/模型权重。
- 真机模型验证（2026-12-25）：安装 ffmpeg 9.1 / ultralytics / open-clip-torch / timm / colorthief 后，
  EasyOCR（L2 OCR）、YOLOv8 目标检测、CLIP 相似度、MiDaS 深度估计、颜色/元数据 handler 均跑通；
  其中发现并修复 MiDaS 非交互 hub 嵌套仓库信任问题（`vision_worker.py` 先 `trust_repo=True`
  预取 rwightman 依赖仓库；回归 `app/tests/tools/visionWorkerMidas.test.ts`）。
- 模型资产位置（受管目录，不污染工作区）：
  - SAM checkpoint：`LIRI_SAM_CHECKPOINT` 或 `~/.pyapp/models/sam_vit_b_01ec64.pth` / `sam_vit_b.pth`；
  - YOLO 权重：`~/.pyapp/models/<model>.pt`（如 `yolov8n.pt`，回归 `app/tests/tools/visionWorkerModels.test.ts`）；
  - SAM 已在 2026-12-25 真机验证通过；`segment-anything` 与 checkpoint 需用户自备（诊断如实报告缺失）。

## 7. 非目标

- 不把视觉下沉到 kernel/core；不把视觉做成 Skill；
- 不新增第三套 IPC/模型路由；不改变现有工具名/schema/审批风险档；
- 不在此方案强制把第三方引擎插件化——只保留清晰扩展点（未来经插件 SDK 注入 engine/provider）。

## 8. 前端共享视觉模块边界（2026-12-25 升级）

视觉在前端同样按**能力域**组织，不新增一级产品页面；由共享代码模块 + 既有入口承载：

- 服务层唯一出口：`client/src/services/visionService.ts`（`analyzeImage` / `analyzeVideo` / `getVisionDiagnostics` + 类型契约）；`imageService.analyze` 委托它；
- 共享 UI 模块：`client/src/components/vision/`（`VisionResultCard` + `analysis/*`）；聊天结果卡片、图片工作台、媒体工作台只消费它，不得各自复制结果渲染/schema；
- 图片工作台（`views/image`）与媒体工作台（`views/MediaPage.tsx`）与聊天（`ChatArea/ImageToolResult`）是入口，不是新的一级模块；
- 前端 `image_analysis.action` 枚举/结果类型必须与后端 `ImageAnalysisTool.params`/输出 schema 对齐（`app/tests/tools/visionBoundary.test.ts` 静态对拍）；
- `diagnostics` 不需要输入文件；诊断面板/入口只读展示 `getVisionCapabilities()` 结果。

## 9. 用户识别（身份能力）边界（未来可选，当前不做）

用户识别（人脸/身份）**不是基础视觉能力**，是未来可选的独立身份能力包：

- 当前不实现、不采集人脸、不建身份表、不自动识别/记录陌生人；
- 未来默认关闭、本地优先、显式“记住我”录入；1:N 仅限已录入名单；
- 仅存 embedding/别名（加密），默认不存原始帧；支持删除/导出；不用于登录/支付/门禁认证；
- 低置信度/多人/遮挡降级，不误叫名字；识别结果作为事件交给 `buddy`/`proactive` 生成问候，身份服务不承载话术；
- 可依赖视觉引擎适配器，但不得混入 `image_analysis` 基础工具或 R49 视觉核心；需单独能力包/开关与隐私约束（PIPL/GDPR 等由产品/法务确认）。
