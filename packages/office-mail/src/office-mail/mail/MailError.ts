/**
 * 邮件领域错误（HTTP 层按 code 映射状态码，避免依赖错误文案字符串匹配）
 */
export type MailErrorCode =
  | 'INVALID_UID'
  | 'INVALID_ATTACHMENT'
  | 'NOT_CONFIGURED'
  | 'AUTH_FAILED'
  | 'SEND_FAILED';

export class MailError extends Error {
  readonly code: MailErrorCode;

  constructor(code: MailErrorCode, message: string) {
    super(message);
    this.name = 'MailError';
    this.code = code;
  }
}
