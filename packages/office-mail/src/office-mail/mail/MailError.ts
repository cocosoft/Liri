/**
 * 邮件领域错误（HTTP 层按 code 映射状态码，避免依赖错误文案字符串匹配）
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

export type MailErrorCode =
  | 'INVALID_UID'
  | 'INVALID_ATTACHMENT'
  | 'NOT_CONFIGURED'
  | 'AUTH_FAILED'
  | 'SEND_FAILED';

export class MailError extends AppError {
  declare readonly code: MailErrorCode;

  constructor(code: MailErrorCode, message: string) {
    super(message, ErrorCategory.EXECUTION, ErrorSeverity.MEDIUM, code);
    this.name = 'MailError';
  }
}
