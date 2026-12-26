// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉能力域边界（R49）静态守门。
 *
 * 约束来源：`.trae/rules/architecture-compliance.md` R49 +
 * `.trae/specs/vision-capability-boundary-20261225.md`。
 * - 视觉工具不得互相 import 工具类；
 * - 云端视觉模型调用只在 infra cloudVisionService 实现（工具/visionAnalyze 禁止直连 AI 端口）；
 * - 工具文件不得直接碰 child_process / sharp（可选引擎走 infra/tool-runtime 适配器）；
 * - 模型可见视觉工具仍由现有能力包开关门控。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_DIR = resolve(import.meta.dir, '../../..');
const read = (relative: string): string =>
  readFileSync(resolve(REPO_DIR, relative), 'utf8');

const VISION_TOOL_FILES = [
  'packages/tool-media/src/tool-media/ImageAnalysisTool.ts',
  'packages/tool-media/src/tool-media/VideoAnalysisTool.ts',
  'packages/tool-media/src/tool-media/PdfExtractTool.ts',
  'packages/tool-media/src/tool-media/DocInspectTool.ts',
  'packages/tool-browser/src/tool-browser/BrowserVisionTool.ts',
] as const;

function packBlock(src: string, pack: string): string {
  const start = src.indexOf(`  ${pack}: {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n  },', start);
  return src.slice(start, end === -1 ? undefined : end);
}

describe('视觉能力域边界（R49）', () => {
  it('视觉工具不互相 import 工具类（共享能力在 mediaL2 / cloudVisionService）', () => {
    const forbidden: Array<[string, RegExp]> = [
      [
        'packages/tool-media/src/tool-media/VideoAnalysisTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/PdfExtractTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/DocInspectTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/ImageAnalysisTool.ts',
        /from\s+['"]\.\/VideoAnalysisTool['"]/,
      ],
      [
        'packages/tool-browser/src/tool-browser/BrowserVisionTool.ts',
        /from\s+['"].*ImageAnalysisTool['"]/,
      ],
    ];
    for (const [file, pattern] of forbidden) {
      expect(read(file), `${file} 不得 import 其他视觉工具类`).not.toMatch(
        pattern
      );
    }
  });

  it('云端视觉路由/映射/规范化/空结果守卫只在 infra cloudVisionService 实现', () => {
    const thinFiles = [
      ...VISION_TOOL_FILES,
      'packages/tool-runtime/src/tool-runtime/visionAnalyze.ts',
    ];
    for (const file of thinFiles) {
      const src = read(file);
      expect(src, `${file} 不得直连 AI runtimePort`).not.toMatch(
        /aiContract\/runtimePort/
      );
      expect(src, `${file} 不得直连 modelCatalog`).not.toMatch(
        /aiContract\/modelCatalog/
      );
      expect(src, `${file} 不得直接做图片规范化`).not.toMatch(
        /normalizeVisionImage/
      );
      expect(src, `${file} 不得直接调用 analyzeImage`).not.toMatch(
        /\.analyzeImage\s*\(/
      );
    }
    const service = read(
      'packages/infra/src/media/vision/cloudVisionService.ts'
    );
    expect(service).toContain(
      'export async function analyzeImageFileWithCloudVision'
    );
    expect(service).toContain(
      'export async function analyzeImageBufferWithCloudVision'
    );
  });

  it('工具文件不直接使用 child_process / sharp（可选引擎走适配器）', () => {
    for (const file of VISION_TOOL_FILES) {
      const src = read(file);
      expect(src, `${file} 不得直接 import child_process`).not.toMatch(
        /from\s+['"](?:node:)?child_process['"]/
      );
      expect(src, `${file} 不得直接 import sharp`).not.toMatch(
        /from\s+['"]sharp['"]/
      );
    }
  });

  it('视觉工具仍由现有能力包开关门控', () => {
    const src = read('app/src/tools/toolCategories.ts');
    expect(packBlock(src, 'media_image')).toContain("'image_analysis'");
    expect(packBlock(src, 'media_video')).toContain("'video_analysis'");
    expect(packBlock(src, 'desktop')).toContain("'browser_vision'");
  });

  it('诊断入口统一导出（getVisionCapabilities）', () => {
    const diagnostics = read(
      'packages/tool-media/src/tool-media/visionDiagnostics.ts'
    );
    expect(diagnostics).toContain(
      'export async function getVisionCapabilities'
    );
    const index = read('packages/tool-media/src/tool-media/index.ts');
    expect(index).toContain('getVisionCapabilities');
  });

  it('前端 image_analysis action 枚举与后端对齐，diagnostics 不要求输入路径', () => {
    const meta = new Set(['name', 'type', 'string', 'action']);
    const backend = read(
      'packages/tool-media/src/tool-media/ImageAnalysisTool.ts'
    );
    const backendBlock = backend.slice(
      backend.indexOf("name: 'action'"),
      backend.indexOf("name: 'inputPath'")
    );
    const backendActions = [...backendBlock.matchAll(/'([a-z_]+)'/g)]
      .map((m) => m[1])
      .filter((a) => !meta.has(a));
    const frontend = read('client/src/components/views/image/toolRegistry.ts');
    const imageAnalysisStart = frontend.indexOf('image_analysis: {');
    const imageAnalysisEnd = frontend.indexOf('  image: {', imageAnalysisStart);
    const frontendBlock = frontend.slice(imageAnalysisStart, imageAnalysisEnd);
    const frontendActions = [
      ...frontendBlock
        .slice(
          frontendBlock.indexOf('name: "action"'),
          frontendBlock.indexOf('name: "inputPath"')
        )
        .matchAll(/"([a-z_]+)"/g),
    ]
      .map((m) => m[1])
      .filter((a) => !meta.has(a));

    expect(frontendActions.sort()).toEqual(backendActions.sort());
    expect(frontendActions).toEqual(
      expect.arrayContaining(['segment', 'depth', 'pdf', 'diagnostics'])
    );
    expect(frontendBlock).toContain(
      'hideWhen: { field: "action", value: "diagnostics" }'
    );
    const inputPathStart = backend.indexOf("name: 'inputPath'");
    expect(backend.slice(inputPathStart, inputPathStart + 200)).toContain(
      'required: false'
    );
  });

  it('前端共享视觉模块存在且聊天/图片/媒体入口消费它', () => {
    const service = read('client/src/services/visionService.ts');
    expect(service).toContain('export async function analyzeImage');
    expect(service).toContain('export async function analyzeVideo');
    expect(service).toContain('export async function getVisionDiagnostics');
    expect(read('client/src/components/vision/VisionResultCard.tsx')).toContain(
      'VideoAnalysisResult'
    );
    expect(read('client/src/components/views/ImagePage.tsx')).toContain(
      'VisionResultCard'
    );
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'handleAnalyzeVideo'
    );
    expect(
      read('client/src/components/ChatArea/ImageToolResult/ImageToolResult.tsx')
    ).toContain('video_analysis');
    expect(read('client/src/utils/toolHumanSummary.ts')).toContain(
      'video_analysis: "tool.name.video_analysis"'
    );
  });

  it('基础能力补齐：依赖条件/诊断入口/媒体图片分析/动作文案', () => {
    const registry = read(
      'client/src/components/views/image/toolRegistry.ts'
    );
    expect(registry).toContain('value: ["compare", "similarity"]');
    expect(registry).toContain('"vision", "full", "pdf"');
    expect(registry).toContain('hideWhen: { field: "action", value: "diagnostics" }');

    const zh = read('client/src/i18n/locales/zh/settings.ts');
    const en = read('client/src/i18n/locales/en/settings.ts');
    for (const action of [
      'metadata',
      'colors',
      'content',
      'compare',
      'full',
      'vision',
      'ocr',
      'objects',
      'similarity',
      'segment',
      'depth',
      'pdf',
      'diagnostics',
    ]) {
      expect(zh).toMatch(new RegExp(`\\b${action}:`));
      expect(en).toMatch(new RegExp(`\\b${action}:`));
    }
    expect(zh).toContain('diagnosticsRun:');
    expect(en).toContain('diagnosticsRun:');

    expect(read('client/src/components/views/ImagePage.tsx')).toContain(
      'handleDiagnostics'
    );
    expect(
      read('client/src/components/views/image/useImageToolExecution.ts')
    ).toContain('getVisionDiagnostics');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'handleAnalyzeImage'
    );
    expect(
      read('client/src/components/ChatArea/ImageToolResult/ImageToolResult.tsx')
    ).toContain('browser_vision');
    expect(read('client/src/utils/toolHumanSummary.ts')).toContain(
      'browser_vision: "tool.name.browser_vision"'
    );
  });

  it('媒体工作台批量视觉分析复用共享服务与结果卡片（不新增一级页面）', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('MAX_BATCH_ANALYSIS');
    expect(hook).toContain('analyzeImage');
    expect(hook).toContain('analyzeVideo');
    const paths = read('client/src/components/views/media/mediaPaths.ts');
    expect(paths).toContain('/v1/images/metadata');
    expect(paths).toContain('/v1/videos/metadata');
    expect(
      read('client/src/components/views/media/BatchAnalysisModal.tsx')
    ).toContain('VisionResultCard');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'handleBatchAnalyze'
    );
    expect(read('client/src/i18n/locales/zh/workspace.ts')).toContain(
      'batchAnalysisDone'
    );
    expect(read('client/src/i18n/locales/en/workspace.ts')).toContain(
      'batchAnalysisDone'
    );
  });

  it('computer_use 截图分析结果走专用视觉卡片（其他动作不受影响）', () => {
    expect(
      read('client/src/components/ChatArea/ToolCallGroup.tsx')
    ).toContain('isComputerScreenshot');
    expect(
      read('client/src/components/ChatArea/ImageToolResult/ImageToolResult.tsx')
    ).toContain('VisionResultCard');
    expect(
      read('client/src/components/vision/analysis/ComputerScreenshotResult.tsx')
    ).toContain('desktopScreenshotAnalysis');
  });

  it('图片工作台支持从图库为 inputPath / comparePath 选图', () => {
    const form = read(
      'client/src/components/views/image/ToolParamForm.tsx'
    );
    expect(form).toContain('selectedField');
    expect(form).toContain('onPickField');
    expect(form).toContain('pickFromGallery');
    expect(read('client/src/components/views/ImagePage.tsx')).toContain(
      'onPickField={tool.setPickField}'
    );
    const registry = read(
      'client/src/components/views/image/toolRegistry.ts'
    );
    expect(registry).toContain('value: ["compare", "similarity"]');
  });

  it('媒体工作台提供视觉能力诊断入口并复用共享结果卡', () => {
    const modal = read(
      'client/src/components/views/media/VisionDiagnosticsModal.tsx'
    );
    expect(modal).toContain('getVisionDiagnostics');
    expect(modal).toContain('VisionResultCard');
    expect(modal).toContain('common.refresh');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'VisionDiagnosticsModal'
    );
  });

  it('图片工作台提供 PDF 首页分析入口（上传附件 → image_analysis pdf）', () => {
    const page = read('client/src/components/views/ImagePage.tsx');
    expect(page).toContain('PdfAnalyzeButton');
    const hook = read(
      'client/src/components/views/image/useImageToolExecution.ts'
    );
    expect(hook).toContain('fileService.upload');
    expect(hook).toContain('analyzeImage("pdf"');
    expect(
      read('client/src/components/views/image/PdfAnalyzeButton.tsx')
    ).toContain('application/pdf');
  });

  it('媒体图片分析支持 segment/depth（本地模型结果卡）', () => {
    const dialog = read(
      'client/src/components/views/media/ImageAnalysisDialog.tsx'
    );
    expect(dialog).toContain('"segment"');
    expect(dialog).toContain('"depth"');
  });

  it('图片工作台所有 action 选项均有中英文文案', () => {
    const registry = read(
      'client/src/components/views/image/toolRegistry.ts'
    );
    const zh = read('client/src/i18n/locales/zh/settings.ts');
    const en = read('client/src/i18n/locales/en/settings.ts');
    for (const action of [
      'resize',
      'crop',
      'rotate',
      'flip',
      'watermark',
      'adjust',
      'convert',
      'grayscale',
      'batch',
      'create',
      'draw',
      'text',
      'clear',
      'export',
      'import',
    ]) {
      expect(registry).toContain(`"${action}"`);
      expect(zh).toMatch(new RegExp(`\\b${action}:`));
      expect(en).toMatch(new RegExp(`\\b${action}:`));
    }
  });

  it('图片工作台 PDF 分析与诊断写入任务历史', () => {
    const hook = read(
      'client/src/components/views/image/useImageToolExecution.ts'
    );
    const pdfSection = hook.slice(hook.indexOf('handlePdfAnalyze'));
    expect(pdfSection).toContain('addHistory');
    expect(pdfSection).toContain('action: "pdf"');
    const diagSection = hook.slice(hook.indexOf('handleDiagnostics'));
    expect(diagSection).toContain('addHistory');
    expect(diagSection).toContain('action: "diagnostics"');
  });

  it('PDF 分析入口默认带文本提取提示词', () => {
    const hook = read(
      'client/src/components/views/image/useImageToolExecution.ts'
    );
    expect(hook).toContain('image.pdfDefaultPrompt');
    expect(read('client/src/i18n/locales/zh/settings.ts')).toContain(
      'pdfDefaultPrompt'
    );
    expect(read('client/src/i18n/locales/en/settings.ts')).toContain(
      'pdfDefaultPrompt'
    );
  });

  it('PDF 支持多页/页码范围分析（前后端）', () => {
    const backend = read(
      'packages/tool-media/src/tool-media/ImageAnalysisTool.ts'
    );
    expect(backend).toContain('normalizePdfPages');
    expect(backend).toContain('pdfPages');
    expect(backend).toContain('pdfFailedPages');
    expect(backend).toContain("name: 'pages'");
    const button = read(
      'client/src/components/views/image/PdfAnalyzeButton.tsx'
    );
    expect(button).toContain('parsePdfPageInput');
    expect(button).toContain('MAX_PDF_PAGES');
    expect(
      read('client/src/components/views/image/pdfPageInput.ts')
    ).toContain('export function parsePdfPageInput');
    expect(
      read('client/src/components/vision/analysis/PdfPagesResult.tsx')
    ).toContain('pdfPages');
    expect(
      read('client/src/components/views/image/useImageToolExecution.ts')
    ).toContain('pages: requestedPages');
  });

  it('图片工具表单正确解析 points 与 pages 输入', () => {
    const form = read(
      'client/src/components/views/image/ToolParamForm.tsx'
    );
    expect(form).toContain('param.name === "points"');
    expect(form).toContain('[;\\n]+');
    const backend = read(
      'packages/tool-media/src/tool-media/ImageAnalysisTool.ts'
    );
    expect(backend).toContain('start + 99');
    expect(backend).toContain("split(',')");
  });

  it('SAM 分割支持点提示交互（后端 points / 前端选点）', () => {
    const backend = read(
      'packages/tool-media/src/tool-media/ImageAnalysisTool.ts'
    );
    expect(backend).toContain('normalizeSegmentPoints');
    expect(backend).toContain('requestParams.points');
    expect(backend).toContain("name: 'points'");
    const dialog = read(
      'client/src/components/views/media/ImageAnalysisDialog.tsx'
    );
    expect(dialog).toContain('MAX_SEGMENT_POINTS');
    expect(dialog).toContain('cursor-crosshair');
    expect(dialog).toContain('pointMode');
    expect(dialog).toContain('segmentBackground');
    expect(dialog).toContain('point.label');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'pointLabels: options.pointLabels'
    );
  });

  it('PDF 分析支持指定页码（后端 page 参数 + 前端入口）', () => {
    const backend = read(
      'packages/tool-media/src/tool-media/ImageAnalysisTool.ts'
    );
    expect(backend).toContain("name: 'page'");
    expect(backend).toContain('startPage: requestedPage');
    expect(backend).toContain('endPage: requestedPage');
    const hook = read(
      'client/src/components/views/image/useImageToolExecution.ts'
    );
    expect(hook).toContain('page: requestedPage');
    expect(
      read('client/src/components/views/image/PdfAnalyzeButton.tsx')
    ).toContain('pdfPage');
    expect(read('client/src/components/views/image/toolRegistry.ts')).toContain(
      'name: "page"'
    );
  });

  it('媒体图库支持仅看已分析素材', () => {
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('onlyAnalyzed');
    expect(page).toContain('analysisSearchIndex.has(item.id)');
    const search = read(
      'client/src/components/views/media/GallerySearchBar.tsx'
    );
    expect(search).toContain('onToggleOnlyAnalyzed');
    expect(search).toContain('media.onlyAnalyzed');
    expect(read('client/src/components/views/media/MediaToolbar.tsx')).toContain(
      'MediaToolbar'
    );
  });

  it('批量视觉分析记录支持按状态筛选', () => {
    const modal = read(
      'client/src/components/views/media/BatchAnalysisModal.tsx'
    );
    expect(modal).toContain('STATUS_FILTERS');
    expect(modal).toContain('statusFilter');
    expect(modal).toContain('batchStatusFilter');
  });

  it('批量视觉分析支持失败项单条重试与全部重试', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('retryEntry');
    expect(hook).toContain('retryFailed');
    expect(hook).toContain('lastOptionsRef');
    expect(hook).toContain('url: item.url');
    const modal = read(
      'client/src/components/views/media/BatchAnalysisModal.tsx'
    );
    expect(modal).toContain('onRetry');
    expect(modal).toContain('onRetryAll');
    expect(modal).toContain('batchRetryAll');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'onRetryAll={batchAnalysis.retryFailed}'
    );
  });

  it('批量视觉分析支持取消进行中的任务', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('cancelRef');
    expect(hook).toContain('const cancel = useCallback');
    expect(hook).toContain('batchCanceled');
    const modal = read(
      'client/src/components/views/media/BatchAnalysisModal.tsx'
    );
    expect(modal).toContain('onCancel');
    expect(modal).toContain('batchCanceledItem');
  });

  it('批量视觉分析支持配置图片 action / 视频 mode / prompt', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('BatchAnalysisOptions');
    expect(hook).toContain('imageAction');
    expect(hook).toContain('videoMode');
    expect(hook).toContain('options?.prompt');
    const dialog = read(
      'client/src/components/views/media/BatchAnalysisDialog.tsx'
    );
    expect(dialog).toContain('IMAGE_ACTIONS');
    expect(dialog).toContain('videoMaxFrames');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'BatchAnalysisDialog'
    );
  });

  it('批量视觉分析弹窗支持复制全部与导出结果', () => {
    const modal = read(
      'client/src/components/views/media/BatchAnalysisModal.tsx'
    );
    expect(modal).toContain('buildBatchAnalysisText');
    expect(modal).toContain('downloadVisionText');
    expect(modal).toContain('batchCopyAll');
    expect(modal).toContain('batchExport');
    expect(modal).toContain('batchExportJson');
    expect(modal).toContain('vision-batch-results.json');
    expect(modal).toContain('handleCopyAll');
  });

  it('共享视觉结果卡支持复制与下载结果文本', () => {
    const card = read('client/src/components/vision/VisionResultCard.tsx');
    expect(card).toContain('visionResultToText');
    expect(card).toContain('downloadVisionText');
    expect(card).toContain('navigator.clipboard');
    expect(card).toContain('image.copyResult');
    expect(card).toContain('image.downloadResult');
  });

  it('视频分析逐帧时间戳可在媒体工作台跳转播放并展示缩略图', () => {
    const result = read(
      'client/src/components/vision/analysis/VideoAnalysisResult.tsx'
    );
    expect(result).toContain('onSeekTimestamp');
    expect(result).toContain('image.videoSeekTo');
    expect(result).toContain('frameThumbnailUrl');
    expect(result).toContain('/v1/videos/thumbnail');
    expect(
      read('client/src/components/views/media/VideoPlayer.tsx')
    ).toContain('seekRequest');
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('videoSeek');
    expect(page).toContain('onSeekTimestamp');
    expect(page).toContain('seekRequest={videoSeek}');
    expect(page).toContain('videoUrl={');
    expect(
      read('app/src/infrastructure/http/handlers/video-handlers.ts')
    ).toContain('seekTime');
  });

  it('媒体对比模式支持 AI 对比/相似度分析', () => {
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('handleCompareAnalysis');
    expect(page).toContain('resolveMediaAbsolutePath');
    expect(page).toContain('ComparePanel');
    const panel = read(
      'client/src/components/views/media/ComparePanel.tsx'
    );
    expect(panel).toContain('media.aiCompare');
    expect(panel).toContain('media.aiSimilarity');
    expect(panel).toContain('compareAnalysis');
  });

  it('分析记录持久化限制单条体积并支持容量收缩', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('MAX_PERSISTED_ENTRY_CHARS');
    expect(hook).toContain('entrySize');
    expect(hook).toContain('serializable.slice(0, count)');
  });

  it('删除媒体项时同步清理其分析记录', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('removeResult');
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('removeAnalysisResult(currentItem.id)');
    expect(page).toContain('removeAnalysisResult(item.id)');
  });

  it('媒体单项分析结果写入分析记录并可查看', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('recordResult');
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('recordAnalysisResult(item, "image_analysis"');
    expect(page).toContain('recordAnalysisResult(item, "video_analysis"');
  });

  it('媒体详情可查看已保存的单项批量分析结果', () => {
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('selectedBatchEntry');
    expect(page).toContain('selectedBatchData');
    expect(page).toContain('media.lastAnalysisView');
  });

  it('媒体图库关键词可检索已保存的批量分析内容', () => {
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('analysisSearchIndex');
    expect(page).toContain('analysis.includes(keyword)');
    expect(page).toContain('batchAnalysis.entries');
  });

  it('批量视觉分析结果持久化并支持再次打开/搜索/清空', () => {
    const hook = read(
      'client/src/components/views/media/useBatchAnalysis.ts'
    );
    expect(hook).toContain('liri.vision.batchAnalysis.v1');
    expect(hook).toContain('localStorage');
    expect(hook).toContain('reopen');
    expect(hook).toContain('clear');
    const modal = read(
      'client/src/components/views/media/BatchAnalysisModal.tsx'
    );
    expect(modal).toContain('batchSearchPlaceholder');
    expect(modal).toContain('batchClear');
    expect(read('client/src/components/views/MediaPage.tsx')).toContain(
      'batchAnalysis.reopen'
    );
  });

  it('媒体工作台图片分析支持选择 action 与自定义 prompt', () => {
    const dialog = read(
      'client/src/components/views/media/ImageAnalysisDialog.tsx'
    );
    expect(dialog).toContain('MediaImageAnalysisAction');
    expect(dialog).toContain('supportsPrompt');
    expect(dialog).toContain('image.actionValues');
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('ImageAnalysisDialog');
    expect(page).toContain('options?.action');
    expect(page).toContain('options?.prompt');
  });

  it('图片省略事件转为聊天可见提示（实时 + 历史派生）', () => {
    const deriver = read(
      'packages/service/src/session/storage/EventMessageDeriver.ts'
    );
    expect(deriver).toContain('"context/image-offload"');
    expect(deriver).toContain('imageOffloadData');
    const derive = read(
      'client/src/stores/chat/deriveConversationBlocks.ts'
    );
    expect(derive).toContain('case "context/image-offload"');
    expect(derive).toContain('imageOffloadData');
    const statusBlock = read(
      'client/src/components/ChatArea/StatusBlock.tsx'
    );
    expect(statusBlock).toContain('chat.imageOffloadNotice');
    expect(statusBlock).toContain('imageOffloadData');
    expect(read('client/src/components/ChatArea/BlockRenderer.tsx')).toContain(
      'imageOffloadData={block.imageOffloadData}'
    );
  });

  it('模型级视觉图片预算可配置并在请求前生效', () => {
    const limits = read('app/src/ai/models/modelImageLimits.ts');
    expect(limits).toContain('imagePixelBudget');
    expect(limits).toContain('imageMaxBytes');
    expect(limits).toContain('Math.min(VISION_IMAGE_MAX_PIXELS');
    const toolImages = read('app/src/ai/toolResultImages.ts');
    expect(toolImages).toContain('getModelImageLimits');
    expect(toolImages).toContain('maxPixels: limits.maxPixels');
    expect(toolImages).toContain('maxBytes: limits.maxBytes');
    const userImages = read('app/src/chat/services/imageMultimodalParts.ts');
    expect(userImages).toContain('getModelImageLimits(modelId)');
    expect(userImages).toContain('shrinkTargetBytes');
    const editor = read('client/src/components/modelAdmin/ModelMetaEditor.tsx');
    expect(editor).toContain('imagePixelBudget');
    expect(editor).toContain('imageMaxBytes');
  });

  it('工具结果图片在聊天工具卡可见（事件 + 历史 + UI）', () => {
    const payloads = read(
      'packages/service/src/session/types/eventPayloads.ts'
    );
    expect(payloads).toContain('images?: ToolResultImage[]');
    const migrator = read(
      'packages/service/src/session/storage/MessageToEventMigrator.ts'
    );
    expect(migrator).toContain('normalizeToolResultImages');
    expect(migrator).toContain('toolResultImages');
    expect(migrator).toContain('images: toolResultImages');
    const derive = read(
      'client/src/stores/chat/deriveConversationBlocks.ts'
    );
    expect(derive).toContain('normalizeToolResultImages(data.images)');
    expect(derive).toContain('resultImages');
    const setMessages = read(
      'client/src/stores/chat/chat-message-set-messages.ts'
    );
    expect(setMessages).toContain('metadata');
    expect(setMessages).toContain('toolResultImages');
    const group = read('client/src/components/ChatArea/ToolCallGroup.tsx');
    expect(group).toContain('resultImages');
    expect(group).toContain('chat.resultImages');
    expect(group).toContain('readFileToPreview(image.path)');
    const fileRead = read(
      'packages/tool-workspace/src/tool-workspace/FileReadTool/FileReadTool.ts'
    );
    expect(fileRead).toContain('images are returned as image blocks');
    expect(fileRead).toContain("'read_image'");
    expect(fileRead).toContain("'view_image'");
    expect(read('app/src/context/promptSections/builtinSections.ts')).toContain(
      '查看本地图片用'
    );
  });

  it('视频/批量分析配置会记忆上次选项', () => {
    const video = read(
      'client/src/components/views/media/VideoAnalysisDialog.tsx'
    );
    expect(video).toContain('liri.vision.videoAnalysis.options.v1');
    expect(video).toContain('loadStoredJson');
    expect(video).toContain('saveStoredJson');
    const batch = read(
      'client/src/components/views/media/BatchAnalysisDialog.tsx'
    );
    expect(batch).toContain('liri.vision.batchAnalysis.options.v1');
    expect(batch).toContain('loadStoredJson');
    expect(batch).toContain('saveStoredJson');
  });

  it('媒体工作台视频分析支持模式/帧数/自定义提示词', () => {
    const dialog = read(
      'client/src/components/views/media/VideoAnalysisDialog.tsx'
    );
    expect(dialog).toContain('VideoAnalysisOptions');
    expect(dialog).toContain('maxFrames');
    expect(dialog).toContain('prompt');
    const page = read('client/src/components/views/MediaPage.tsx');
    expect(page).toContain('VideoAnalysisDialog');
    expect(page).toContain('options?.mode');
    expect(page).toContain('options?.maxFrames');
    expect(page).toContain('options?.prompt');
  });
});
