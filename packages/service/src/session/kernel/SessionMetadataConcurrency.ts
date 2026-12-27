import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
export const SESSION_METADATA_CONFLICT_CODE = 'SESSION_METADATA_CONFLICT' as const;

/** 读取 metadata.metadataRevision（缺失/非法按 0 处理） */
export function readMetadataRevision(metadata: unknown): number {
  if (!metadata || typeof metadata !== 'object') return 0;
  const raw = (metadata as Record<string, unknown>).metadataRevision;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
    ? raw
    : 0;
}

export class SessionMetadataConflictError extends AppError {
  override code: typeof SESSION_METADATA_CONFLICT_CODE =
    SESSION_METADATA_CONFLICT_CODE;
  readonly statusCode = 409;
  constructor(
    readonly sessionId: string,
    readonly expectedRevision: number,
    readonly currentRevision: number
  ) {
    super(
      `session metadata revision conflict for ${sessionId}: expected ${expectedRevision}, current ${currentRevision}`,
      ErrorCategory.OPERATION,
      ErrorSeverity.MEDIUM,
      SESSION_METADATA_CONFLICT_CODE
    );
    this.name = 'SessionMetadataConflictError';
  }
}

export function assertMetadataRevision(
  expected: number | undefined,
  current: number,
  sessionId: string
): void {
  if (expected !== undefined && expected !== current) {
    throw new SessionMetadataConflictError(sessionId, expected, current);
  }
}

export function nextMetadataRevision(current: number): number {
  return current + 1;
}
