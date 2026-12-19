import { XlsxConverter } from './XlsxConverter';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';

/**
 * 旧 XlsConverter 复用统一 Xlsx 抽取实现（2026-12-19，Phase 1 OFF-17）。
 */
export class XlsConverter extends XlsxConverter {
  override readonly name = 'xls';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.xls'];
  override readonly supportedMimeTypes = ['application/vnd.ms-excel'];
}
