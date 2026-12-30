/**
 * 日历领域错误（HTTP 层按 code 映射状态码，禁止按错误文案字符串匹配）
 */
export type CalendarErrorCode =
  | 'INVALID_ID'
  | 'NOT_FOUND'
  | 'INVALID_SUMMARY'
  | 'INVALID_STATUS'
  | 'INVALID_TIME'
  | 'INVALID_RANGE';

export class CalendarError extends Error {
  readonly code: CalendarErrorCode;

  constructor(code: CalendarErrorCode, message: string) {
    super(message);
    this.name = 'CalendarError';
    this.code = code;
  }
}
