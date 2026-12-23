/**
 * 生成 / 编辑后的自动视觉检查：渲染第 1 页并附到工具结果（T-11 闭环）。
 * 供 doc_generate / office:doc-pipeline 等产物输出复用；缺渲染引擎时如实返回未执行，不伪造图。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { AUTO_VISUAL_CHECK_TIMEOUT_MS } from '@openliri/infra/constants/mediaLimits';
import type { ToolResultImage } from '../../utils/toolContract/ToolResult';
import { persistToolResultImages } from '../toolResultImages';
import { DocumentRenderError, renderDocument } from './renderService';

const logger = getLogger('media:doc:visual-check');

export interface DocumentVisualCheckOutcome {
  images: ToolResultImage[];
  note: string;
}

export async function renderGeneratedDocumentVisualCheck(
  filePath: string,
  options?: { sessionId?: string; pageRange?: string; timeoutMs?: number }
): Promise<DocumentVisualCheckOutcome> {
  try {
    const rendered = await renderDocument(filePath, {
      pageRange: options?.pageRange ?? '1',
      dpi: 96,
      format: 'jpeg',
      timeoutMs: options?.timeoutMs ?? AUTO_VISUAL_CHECK_TIMEOUT_MS,
    });
    const refs: ToolResultImage[] = rendered.pages.map((p) => ({
      path: p.imagePath,
      mimeType: p.format === 'png' ? 'image/png' : 'image/jpeg',
      ...(p.width ? { width: p.width } : {}),
      ...(p.height ? { height: p.height } : {}),
    }));
    let pages = rendered.pages;
    let persistedRefs = refs;
    if (refs.length > 0) {
      const persisted = await persistToolResultImages(refs, {
        sessionId: options?.sessionId,
      });
      if (persisted.images.length === refs.length) {
        persistedRefs = persisted.images;
        pages = rendered.pages.map((p) => {
          const mapped = persisted.mapping.get(p.imagePath);
          return mapped && mapped !== p.imagePath
            ? { ...p, imagePath: mapped }
            : p;
        });
      }
    }
    const first = pages[0];
    if (!first) {
      return {
        images: persistedRefs,
        note: '\n\n视觉检查：未渲染出页面，请改用 doc_inspect / file_read 核对，不得将未渲染产物判为视觉验收通过。',
      };
    }
    const extras = [
      first.blank ? '空白/透明页，不得当作有效预览' : '',
      rendered.missingFonts && rendered.missingFonts.length > 0
        ? `缺失字体：${rendered.missingFonts.join(', ')}`
        : '',
    ].filter(Boolean);
    const note =
      `\n\n视觉检查：已渲染第 1 页（${rendered.renderer}，${first.imagePath}${extras.length > 0 ? `；${extras.join('；')}` : ''}）。` +
      `页面图已附带，可直接检查版式；更多页请调用 document_render(file_path=${JSON.stringify(filePath)}, pageRange="1-3", attachToContext=true)。` +
      (first.blank ? '不得将空白页判为视觉验收通过。' : '');
    return { images: persistedRefs, note };
  } catch (err) {
    const message =
      err instanceof DocumentRenderError
        ? `${err.message}${err.hint ? `（${err.hint}）` : ''}`
        : err instanceof Error
          ? err.message
          : String(err);
    logger.warn('文档视觉检查渲染失败（文档已生成）', {
      filePath,
      message,
    });
    const cleanMessage = message.replace(/[。.]+$/g, '');
    return {
      images: [],
      note: `\n\n视觉检查未执行：${cleanMessage}。文档已正常生成；不得将未渲染的产物判为视觉验收通过。`,
    };
  }
}
