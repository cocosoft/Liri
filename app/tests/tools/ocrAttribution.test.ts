// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13（真机验收回归）：本机 OCR 的两条判据。
 *
 * 1. **归因**（INV-EC-O2）：OCR「跑了但没识别到字」不得说成「引擎不可用」；
 * 2. **预算**：首次调用要下载/加载模型，30s 会把「还在下载」误判成「本机不可用」。
 *
 * 真机证据见 `dev_docs/fix_plans/PDF读取与OCR视觉通道内置方案.md` §9：
 * `pages=101-102 → SOURCES=text,ocr`；`pages=5 → tool_error「OCR 已执行但未识别到文字」`。
 */
import { describe, expect, it } from 'bun:test';
import {
  emptyPdfExtractionError,
  sparsePageFallbackError,
} from '@openliri/tool-media';
import { L2_DEFAULT_TIMEOUT_MS } from '@openliri/tool-media/ImageAnalysisTool';

describe('sparsePageFallbackError：OCR 空结果如实归因', () => {
  it('OCR 执行了但没识别到文字 ⇒ 说「未识别到文字」，不说「不可用」', () => {
    const message = sparsePageFallbackError({
      pageNumber: 5,
      ocrRanButEmpty: true,
    });
    expect(message).toContain('第 5 页');
    expect(message).toContain('OCR 已执行但未识别到文字');
    expect(message).not.toContain('不可用');
    expect(message).toContain('mode="vision"');
    expect(message).toContain('mode="render"');
  });

  it('OCR 未跑/不可用 ⇒ 给出可照抄的外传开关（INV-EC-A4）', () => {
    const message = sparsePageFallbackError({
      pageNumber: 3,
      ocrRanButEmpty: false,
    });
    expect(message).toContain('不可用');
    expect(message).toContain('document_render');
    expect(message).toContain('allowCloudUpload=true');
  });

  it('云端视觉有错误时优先透出该错误（不覆盖真实原因），并给出替代通道', () => {
    const message = sparsePageFallbackError({
      pageNumber: 7,
      cloudError: '云端视觉识别未返回文本',
      ocrRanButEmpty: true,
    });
    expect(message).toContain('云端视觉识别未返回文本');
    expect(message).toContain('document_render');
    expect(message).toContain('image_analysis(action="vision")');
  });
});

describe('emptyPdfExtractionError：整次无文本时必须可行动', () => {
  it('本机 OCR 不可用 ⇒ 归因环境层，并给出 document_render 与 vision 入口', () => {
    const message = emptyPdfExtractionError({
      mode: 'auto',
      ocrRanButEmpty: false,
      ocrUnavailable: true,
    });
    expect(message).toContain('本机 OCR 不可用');
    expect(message).toContain('document_render');
    expect(message).toContain('allowCloudUpload=true');
  });

  it('OCR 执行但为空 ⇒ 不说成不可用，提示勿重复重试', () => {
    const message = emptyPdfExtractionError({
      mode: 'auto',
      ocrRanButEmpty: true,
      ocrUnavailable: false,
    });
    expect(message).toContain('OCR 已执行但未识别到文字');
    expect(message).not.toContain('不可用');
    expect(message).toContain('请勿重复调用同一通道重试');
    expect(message).toContain('document_render');
  });

  it('云端视觉错误优先透出，并指向渲染看图', () => {
    const message = emptyPdfExtractionError({
      mode: 'vision',
      cloudError: '云端视觉识别未返回文本',
      ocrRanButEmpty: false,
      ocrUnavailable: false,
    });
    expect(message).toContain('云端视觉识别未返回文本');
    expect(message).toContain('document_render');
  });

  it('text 模式全空 ⇒ 明说是无文本层（扫描件），不只回一句“无文本”', () => {
    const message = emptyPdfExtractionError({
      mode: 'text',
      ocrRanButEmpty: false,
      ocrUnavailable: false,
    });
    expect(message).toContain('没有可用文本层');
    expect(message).toContain('document_render');
  });
});

describe('L2_DEFAULT_TIMEOUT_MS：首次调用要容纳模型下载/加载', () => {
  it('不少于 5 分钟（30s 会把「模型还在下载」误判为本机不可用）', () => {
    expect(L2_DEFAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000);
  });
});
