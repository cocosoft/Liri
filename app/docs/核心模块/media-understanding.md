# Media 理解 - 媒体理解模块

## 概述

媒体理解模块提供对图片和视频内容的分析处理能力，包括图片信息提取、格式转换、视频元数据获取等操作，通过 ImageTool 和 VideoTool 实现。

## 图片处理

```typescript
import { ImageTool } from '@openliri/tool-media';

const tool = new ImageTool();

// 获取图片信息
const info = await tool.execute({
  action: "info",
  inputPath: "path/to/image.jpg"
});

// 图片格式转换
const converted = await tool.execute({
  action: "convert",
  inputPath: "path/to/image.png",
  outputPath: "path/to/image.jpg",
  format: "jpeg",
  quality: 85
});

// 调整图片大小
const resized = await tool.execute({
  action: "resize",
  inputPath: "path/to/image.jpg",
  outputPath: "path/to/resized.jpg",
  width: 800,
  height: 600
});
```

## AI 视觉分析

Liri 的 AI 模型层（如 DeepSeek）原生支持图片理解能力，可在对话中直接分析图片内容：

```typescript
// AI 模型调用时自动支持图片输入
const response = await ai.complete({
  messages: [
    { role: "user", content: "这张图片里有什么？" }
  ],
  images: ["path/to/image.jpg"]  // 附带的图片
});
```

## 支持的模型

AI 视觉理解能力由 AI 提供商模型原生提供，不依赖独立的理解工具。

## 图像分析操作（`image_analysis`）

- L1（本地，无模型依赖）：`metadata`、`colors`（真实解码像素统计）、`content`、`compare`、`full`
- L2（本地 Python worker，按需模型）：`ocr`、`objects`、`similarity`、`segment`（SAM，需 checkpoint）、`depth`（MiDaS）
- L3（云端视觉模型）：`vision`、`full` 带 `prompt`；`ocr`/`objects` 在 L2 不可用时降级到视觉模型
- `pdf`：提取 PDF 首页后执行 `full` 分析
- `diagnostics`：无需 `inputPath`，返回本地引擎（sharp/ffmpeg/ffprobe）、Python worker 可选模型状态与云端视觉配置（`getVisionCapabilities()`）

## 视频分析（`video_analysis`）

`VideoAnalysisTool` 通过 `VideoProcessor.extractFrames` 提取关键帧（场景检测优先，静态视频回退均匀采样，时间戳来自 ffmpeg `showinfo`），再逐帧调用共享云端视觉服务（`analyzeImageFileWithCloudVision`）走既有视觉模型路由，输出视频级 `summary` 与逐帧 `frames`。`ffmpeg` 不可用时如实归为 `env_unavailable`。

## 架构定位与边界（R49）

视觉是**第一方可插拔能力域（bundled capability pack）**，不是 Skill，也不下沉 kernel/core。设计见 `.trae/specs/vision-capability-boundary-20261225.md`，规则见 `.trae/rules/architecture-compliance.md` R49：

- 云端视觉模型路由/provider 映射/SVG 栅格化/图片规范化/空描述守卫的唯一实现点：`packages/infra/src/media/vision/cloudVisionService.ts`；
- 工具（`ImageAnalysisTool` / `VideoAnalysisTool` / `PdfExtractTool` / `DocInspectTool` / `BrowserVisionTool`）不得互相 import 工具类；本地 L2 共享端口在 `packages/tool-media/src/tool-media/mediaL2.ts`；
- sharp/ffmpeg/ffprobe/Python 模型是可选外部引擎依赖，经 infra/tool-runtime 适配器访问；缺失时业务归 `env_unavailable`，不拖垮启动；
- 能力包开关：`image_analysis` → `TOOL_PACK_MEDIA_IMAGE`，`video_analysis` → `TOOL_PACK_MEDIA_VIDEO`，`browser_vision` → `TOOL_PACK_DESKTOP`；
- 统一诊断：`getVisionCapabilities()`（`@openliri/tool-media` 导出；模型可见入口 `image_analysis(action="diagnostics")`）汇总 sharp/ffmpeg/ffprobe、Python worker 可选模型安装状态与云端视觉配置；worker 侧对应 `capabilities` RPC（`importlib.util.find_spec` 轻量探测）。
- 前端共享视觉模块（不新增一级页面）：服务层 `client/src/services/visionService.ts`（`analyzeImage` / `analyzeVideo` / `getVisionDiagnostics`）；结果渲染 `client/src/components/vision/`（`VisionResultCard` + `analysis/*`，聊天结果卡/图片工作台/媒体工作台共用；含 `browser_vision` 浏览器截图分析结果卡）；桌面截图分析结果（`computer_use` 的 `screenshot + analyze=true`）同样走共享视觉卡片；入口仍是图片工作台、媒体工作台与聊天工具结果卡；图片工作台与媒体工作台均提供视觉能力诊断入口（复用共享诊断结果卡，媒体端支持刷新重测），媒体工作台图片分析可选择 action（vision/ocr/full/objects/metadata/colors/content/segment/depth）与自定义 prompt，`segment` 支持在预览图上切换前景/背景点并点击添加点提示（最多 20 点），图片工具表单 `points` 用分号分隔多组坐标（如 `100,200; 300,400`），`pages` 表单支持 `1-3,5` 范围字符串，后端 `points`/`pointLabels` 透传 SAM worker，视频分析可配置 mode/maxFrames/prompt，逐帧结果展示按时间点截帧缩略图且时间戳可点击跳转播放器（`/v1/videos/thumbnail?...&t=秒`）；工具结果图片（`file_read` 读取图片、`document_render` 页面等）通过 `tool/result` 事件 `images` 与历史消息 `metadata.toolResultImages` 传到聊天工具卡并支持点击预览；模型级视觉图片预算可通过模型元数据覆盖 `imagePixelBudget` / `imageMaxBytes` 收紧（工具结果图片与用户附图请求前按预算规范化）；工具结果图片被省略时 `context/image-offload` 事件会派生为聊天内 `image_offload` 状态块提示（实时与历史回放同源，随所属助手消息参与压缩折叠）；`file_read` 的 searchHint 与系统提示明确本地图片作为图片块读取，并兼容 `read_image`/`view_image` 别名；另支持批量分析（上限 12、并发 2、进行中可取消、失败项可单条或全部重试；视频/批量分析配置会记忆上次选项；可配置图片 action、视频 mode/帧数与 prompt；结果本地持久化（单条 >200KB 的 base64 大结果不落库，容量不足时从旧记录收缩），可再次打开、按关键词/状态筛选与清空；图库支持按关键词检索已保存的分析内容与“仅已分析”筛选，对比模式支持 AI 对比（元数据）/相似度（CLIP）分析，单项/批量分析结果都会写入分析记录（删除媒体项时同步清理），选中项详情可查看上次分析结果；共享视觉结果卡支持一键复制/下载结果文本，批量结果弹窗支持复制全部/导出文本/导出 JSON）；图片工作台提供 PDF 指定页/多页分析入口（上传附件 + 页码，如 `1` / `1-3,5`，最多 10 页 → `image_analysis(action="pdf", page=N / pages=[...], prompt=文本提取提示词)`，10MB 上限；单页保持旧返回形状，多页返回 `pdfPages` 逐页结果与 `pdfFailedPages`；默认提示词要求提取页面文字并描述内容，云视觉不可用时仍返回元数据/色彩/内容）；PDF 分析与视觉诊断都会写入任务历史，可回放。

### 本地引擎与可选模型依赖

这些均为可选外部依赖（缺失时对应动作归 `env_unavailable`，不影响启动）：

| 引擎/模型 | 启用方式 | 说明 |
|---|---|---|
| sharp | 随依赖安装 | 图片解码/缩放/格式转换/色彩统计 |
| ffmpeg / ffprobe | 安装并加入 PATH（如 `winget install Gyan.FFmpeg`） | 视频元信息与关键帧提取；FFmpeg 9+ 用 `-fps_mode vfr`，旧版回退 `-vsync vfr` |
| EasyOCR | `pip install easyocr` | L2 OCR（`ocr` 动作；缺 OCR 任务时 L3 降级） |
| ultralytics | `pip install ultralytics` | YOLOv8 目标检测；权重缓存在 `~/.pyapp/models/<model>.pt` |
| open-clip-torch | `pip install open-clip-torch` | CLIP 图片语义相似度 |
| timm + torch（MiDaS） | `pip install timm torch` | 深度估计；MiDaS 权重由 torch.hub 缓存在 `~/.cache/torch/hub` |
| segment-anything + SAM checkpoint | `pip install segment-anything` + 将 `sam_vit_b_01ec64.pth` 放到 `~/.pyapp/models/` 或设 `LIRI_SAM_CHECKPOINT` | SAM 分割（`segment` 动作）；缺失时诊断给出安装提示 |
| colorthief / Pillow | `pip install colorthief Pillow` | worker 侧颜色/元数据 handler |

## 输入格式

- 图片: PNG, JPG, JPEG, GIF, WebP, BMP
- 视频元数据: MP4, AVI, MOV, WebM

## 使用场景

- 图片格式转换和尺寸调整
- 图片元数据提取
- AI 对话中的图片内容理解
- 文件类型转换（通过 converter 工具链）
