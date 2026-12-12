/**
 * 安全日志工具
 * 提供安全的错误记录功能，自动清理敏感信息
 *
 * @deprecated 未接线（零生产消费者，2026-12-12 P4/R19 观察期）。`SafeLogger`
 * 只经 `error/index.ts` barrel 转出，全仓零调用点；日志出口的唯一 owner 是
 * `Logger`（`packages/infra/src/monitoring/logs/Logger.ts`）+ `handleError`。
 * 观察期内若被调用会发一次 `DeprecationWarning`；退役前需完成 CD01–CD06 六步核查。
 */

// 2026-11-01 P1 解环：基础模块改走 kernel 日志门面（原先直接依赖 monitoring，造成同层环；
// `LogLevel` 在该文件内无使用，属死导入，一并移除）。
import { getLogger } from '@openliri/kernel/loggerFacade';

const logger = getLogger('safeLog');
import {
  AppError,
  TelemetrySafeError,
  ErrorCategory,
  ErrorSeverity,
} from './types';
import { ErrorUtils, warnUnwiredErrorModule } from './utils';

/**
 * 安全日志类
 */
export class SafeLogger {
  /**
   * 安全地记录错误
   * @param error 错误对象
   * @param context 额外上下文
   */
  static logError(error: Error, context?: Record<string, unknown>): void {
    // 将错误转换为安全错误
    const safeError = this.toSafeError(error);

    // 提取错误信息
    const errorInfo = ErrorUtils.extractErrorInfo(safeError);

    // 记录错误
    logger.error(errorInfo.message, {
      category: errorInfo.category,
      severity: errorInfo.severity,
      code: errorInfo.code,
      context: errorInfo.context || context,
      stack: errorInfo.stack,
    });
  }

  /**
   * 安全地记录警告
   * @param message 警告信息
   * @param context 额外上下文
   */
  static logWarning(message: string, context?: Record<string, unknown>): void {
    const safeContext = context ? this.sanitizeContext(context) : undefined;
    logger.warn(message, safeContext);
  }

  /**
   * 安全地记录信息
   * @param message 信息
   * @param context 额外上下文
   */
  static logInfo(message: string, context?: Record<string, unknown>): void {
    const safeContext = context ? this.sanitizeContext(context) : undefined;
    logger.info(message, safeContext);
  }

  /**
   * 将错误转换为安全错误
   * @param error 错误对象
   * @returns 安全错误对象
   */
  static toSafeError(error: Error): Error {
    warnUnwiredErrorModule('SafeLogger');
    if (error instanceof TelemetrySafeError) {
      return error;
    }

    if (error instanceof AppError) {
      return new TelemetrySafeError(
        error.message,
        error.category,
        error.severity,
        undefined,
        error.code,
        error.context
      );
    }

    // 对于普通错误，创建一个安全错误
    const category = ErrorUtils.categorizeError(error);
    const severity = ErrorUtils.getErrorSeverity(error);

    return new TelemetrySafeError(
      error.message || 'Unknown error',
      category,
      severity,
      undefined,
      undefined,
      { originalError: error.name }
    );
  }

  /**
   * 清理上下文，移除敏感信息
   * @param context 上下文
   * @returns 清理后的上下文
   */
  private static sanitizeContext(
    context: Record<string, unknown>
  ): Record<string, unknown> {
    const sensitiveKeys = [
      'password',
      'token',
      'apiKey',
      'secret',
      'credential',
      'auth',
      'key',
    ];
    const safeContext: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(context)) {
      if (
        sensitiveKeys.some((sensitiveKey) =>
          key.toLowerCase().includes(sensitiveKey.toLowerCase())
        )
      ) {
        safeContext[key] = '***REDACTED***';
      } else if (typeof value === 'object' && value !== null) {
        safeContext[key] = this.sanitizeContext(
          value as Record<string, unknown>
        );
      } else if (value !== undefined) {
        safeContext[key] = value;
      }
    }

    return safeContext;
  }

  /**
   * 安全地记录详细错误信息
   * @param error 错误对象
   * @param operation 操作名称
   * @param context 额外上下文
   */
  static logDetailedError(
    error: Error,
    operation: string,
    context?: Record<string, unknown>
  ): void {
    const safeError = this.toSafeError(error);
    const errorInfo = ErrorUtils.extractErrorInfo(safeError);

    logger.error(`${operation} failed`, {
      operation,
      error: {
        message: errorInfo.message,
        category: errorInfo.category,
        severity: errorInfo.severity,
        code: errorInfo.code,
      },
      context: errorInfo.context || context,
      stack: errorInfo.stack,
    });
  }

  /**
   * 安全地记录错误摘要
   * @param error 错误对象
   * @param operation 操作名称
   */
  static logErrorSummary(error: Error, operation: string): void {
    const safeError = this.toSafeError(error);
    const errorInfo = ErrorUtils.extractErrorInfo(safeError);

    logger.warn(`${operation} encountered an error`, {
      operation,
      errorMessage: errorInfo.message,
      errorCategory: errorInfo.category,
      errorCode: errorInfo.code,
    });
  }

  /**
   * 获取安全的错误信息（不包含敏感信息）
   * @param error 错误对象
   * @returns 安全的错误信息
   */
  static getSafeErrorInfo(error: Error): {
    message: string;
    category: ErrorCategory;
    severity: ErrorSeverity;
    code?: string;
  } {
    const safeError = this.toSafeError(error);
    const errorInfo = ErrorUtils.extractErrorInfo(safeError);

    return {
      message: errorInfo.message,
      category: errorInfo.category,
      severity: errorInfo.severity,
      code: errorInfo.code,
    };
  }
}
