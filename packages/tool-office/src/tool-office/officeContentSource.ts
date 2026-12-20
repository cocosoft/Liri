/**
 * 本地文件 → Markdown 统一入口（content_file 读取）
 *
 * 供 `doc_generate` / `pdf` / `file_convert` 共用：
 * - 文档格式（docx/xlsx/pptx/pdf/ofd + LibreOffice Kit 可转换的旧格式）走
 *   `documentReadService` 统一抽取（与 `doc_inspect` / `file_read` 同源）；
 * - 其他格式（html/md/txt/csv/epub/...）走既有 `ConverterEngine`。
 */
import { readFileSync, statSync } from 'fs';
import {
  detectDocumentFormat,
  extractDocument,
  getDocumentHandler,
  legacyOfficeConvertTarget,
} from '@openliri/infra/media/doc/documentReadService';
import { getConverterEngine } from './converter/engine/ConverterEngine';
import { FileTypeDetector } from './converter/engine/FileTypeDetector';

export async function readFileAsMarkdown(filePath: string): Promise<string> {
  const buffer = readFileSync(filePath);
  const detected = await detectDocumentFormat(filePath, { buffer });
  const handler = getDocumentHandler(detected.format);
  const isLegacyOffice = legacyOfficeConvertTarget(filePath) !== null;

  if (handler || isLegacyOffice) {
    const extracted = await extractDocument(
      filePath,
      isLegacyOffice ? {} : { format: detected.format, buffer }
    );
    return extracted.markdown ?? extracted.text ?? '';
  }

  const info = new FileTypeDetector().detect(filePath, statSync(filePath).size);
  const converted = await getConverterEngine().convertContent(info, buffer);
  return converted.markdown || buffer.toString('utf-8');
}
