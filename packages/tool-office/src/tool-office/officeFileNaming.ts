import { sanitizeFileName as sanitizeFileNameBase } from '@openliri/service/services/file/fileNaming';

/** 办公文档输出文件名清洗（与 doc_generate 历史规则一致）。 */
export function sanitizeOfficeFileName(name: string): string {
  return sanitizeFileNameBase(name)
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 120);
}

/**
 * 2026-12-19（T2-2）：产物回执统一说明（doc_generate / pdf / file_convert 共用）。
 * 明确产物默认落全局输出目录、不自动进入「成果」面板、项目交付物用 write_project_file。
 */
export const GLOBAL_OUTPUT_RECEIPT_NOTE =
  '产物位于全局输出目录（~/.pyapp/output/），不属于任何项目、不自动进入「成果」面板；如需作为项目交付物，请用 write_project_file 写入项目 output/。';
