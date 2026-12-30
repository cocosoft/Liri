/**
 * 文档领域错误（HTTP 层按 code 映射状态码，避免依赖错误文案字符串匹配）
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

export type DocErrorCode = 'INVALID_PATH';

export class DocError extends AppError {
  declare readonly code: DocErrorCode;

  constructor(code: DocErrorCode, message: string) {
    super(message, ErrorCategory.VALIDATION, ErrorSeverity.LOW, code);
    this.name = 'DocError';
  }
}
