/**
 * pdfjs-dist legacy 运行时加载（唯一入口）
 *
 * 统一 `PdfTextLayer`（文本层抽取）与 `PdfPageExtractor`（页渲染回退）的模块解析：
 * - 常规运行时：`require('pdfjs-dist/legacy/build/pdf')`；
 * - 编译产物：`loadExternal` 按 exe 锚点解析 external 依赖。
 *
 * 两处不再各自维护 require / 动态 import / worker 路径解析。
 */
import * as path from 'path';
import {
  loadExternal,
  resolvePdfjsDistPath,
} from '@openliri/infra/utils/externalDeps';

export interface PdfjsLegacyRuntime {
  getDocument: (options: Record<string, unknown>) => {
    promise: Promise<unknown>;
  };
  OPS?: Record<string, number>;
  GlobalWorkerOptions?: { workerSrc?: string };
}

let cachedPdfjsRuntime: PdfjsLegacyRuntime | null = null;
let pdfjsRuntimeError: Error | null = null;

/** 加载 pdfjs-dist legacy 模块（带缓存；失败后抛出可行动错误） */
export function loadPdfjsLegacyRuntime(): PdfjsLegacyRuntime {
  if (cachedPdfjsRuntime) return cachedPdfjsRuntime;
  if (pdfjsRuntimeError) throw pdfjsRuntimeError;
  try {
    cachedPdfjsRuntime = require(
      'pdfjs-dist/legacy/build/pdf'
    ) as PdfjsLegacyRuntime;
    return cachedPdfjsRuntime;
  } catch {
    // @ignore-catch — 开发/编译差异由 loadExternal 兜底解析（下方统一报错）
  }
  try {
    cachedPdfjsRuntime = loadExternal(
      'pdfjs-dist/legacy/build/pdf'
    ) as PdfjsLegacyRuntime;
    return cachedPdfjsRuntime;
  } catch (fallbackError) {
    pdfjsRuntimeError = new Error(
      `PDF 解析依赖 pdfjs-dist 不可用。运行: bun add pdfjs-dist。原始错误: ${String(fallbackError)}`
    );
    throw pdfjsRuntimeError;
  }
}

/** 解析 pdfjs worker 文件路径（页渲染回退设置 `GlobalWorkerOptions.workerSrc` 用） */
export function resolvePdfjsWorkerPath(): string | null {
  try {
    return require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  } catch {
    // @ignore-catch — 回退到包目录拼接（编译产物/工作区提升场景）
  }
  try {
    return path.join(
      resolvePdfjsDistPath(),
      'legacy',
      'build',
      'pdf.worker.mjs'
    );
  } catch {
    // @ignore-catch — 无法解析时由调用方保留 pdfjs 内部回退
    return null;
  }
}
