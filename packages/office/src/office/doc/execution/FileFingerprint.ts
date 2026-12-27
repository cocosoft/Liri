/**
 * 文件指纹与保存前版本复检（阶段 2，2026-12-25）
 *
 * 编辑链路用 `(size, mtimeMs, sha256)` 三元组作为源文件基线：执行前记录，
 * 保存前复检；不一致说明文件在编辑期间被其他程序/轮次修改，必须失败
 * `file_changed`，不覆盖、不半写。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export interface FileFingerprint {
  size: number;
  mtimeMs: number;
  sha256: string;
}

export function sha256OfBuffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function captureFileFingerprint(filePath: string): FileFingerprint {
  const stat = statSync(filePath);
  const buf = readFileSync(filePath);
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: sha256OfBuffer(buf),
  };
}

export function isSameFileFingerprint(
  a: FileFingerprint,
  b: FileFingerprint
): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.sha256 === b.sha256;
}

/** 编辑期间源文件被外部修改（工具失败归因 `file_changed`） */
export class OfficeFileChangedError extends AppError {
  readonly failureKind = 'file_changed' as const;

  constructor(filePath: string) {
    super(
      `文件在编辑期间被其他程序/轮次修改，请重新读取后再改：${filePath}`,
      ErrorCategory.OPERATION,
      ErrorSeverity.MEDIUM,
      'file_changed'
    );
    this.name = 'OfficeFileChangedError';
  }
}

export function assertFileUnchanged(
  filePath: string,
  baseline: FileFingerprint
): void {
  const current = captureFileFingerprint(filePath);
  if (!isSameFileFingerprint(baseline, current)) {
    throw new OfficeFileChangedError(filePath);
  }
}
