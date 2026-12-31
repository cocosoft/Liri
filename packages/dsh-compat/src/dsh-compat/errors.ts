/** DSH 兼容层统一错误类型（继承 AppError，稳定错误码便于诊断/断言）。 */

import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

export type DshCompatErrorCode =
  | 'INVALID_DATA_ROOT'
  | 'INVALID_PROFILE_NAME'
  | 'INVALID_VERSION'
  | 'RUNTIME_MISSING'
  | 'PROVISION_FAILED'
  | 'CLI_FAILED'
  | 'PROFILE_INVALID'
  | 'BUNDLE_INVALID'
  | 'STARTUP_FAILED'
  | 'STARTUP_TIMEOUT'
  | 'STOP_FAILED'
  | 'BRIDGE_FAILED'
  | 'PROXY_FAILED'
  | 'DISABLED'
  | 'INVALID_ARGUMENT';

export class DshCompatError extends AppError {
  declare readonly code: DshCompatErrorCode;

  constructor(
    code: DshCompatErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(
      message,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      code,
      options?.cause !== undefined
        ? {
            cause:
              options.cause instanceof Error
                ? options.cause.message
                : String(options.cause),
          }
        : undefined
    );
    this.name = 'DshCompatError';
  }
}
