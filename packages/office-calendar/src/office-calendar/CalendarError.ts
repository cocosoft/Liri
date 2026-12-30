/**
 * 日历领域错误（HTTP 层按 code 映射状态码，禁止按错误文案字符串匹配）
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

export type CalendarErrorCode =
  | 'INVALID_ID'
  | 'NOT_FOUND'
  | 'INVALID_SUMMARY'
  | 'INVALID_STATUS'
  | 'INVALID_TIME'
  | 'INVALID_RANGE';

export class CalendarError extends AppError {
  declare readonly code: CalendarErrorCode;

  constructor(code: CalendarErrorCode, message: string) {
    super(message, ErrorCategory.VALIDATION, ErrorSeverity.LOW, code);
    this.name = 'CalendarError';
  }
}
