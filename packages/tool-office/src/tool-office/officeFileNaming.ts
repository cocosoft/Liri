import { sanitizeFileName as sanitizeFileNameBase } from '@openliri/service/services/file/fileNaming';

/** 办公文档输出文件名清洗（与 doc_generate 历史规则一致）。 */
export function sanitizeOfficeFileName(name: string): string {
  return sanitizeFileNameBase(name)
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 120);
}
