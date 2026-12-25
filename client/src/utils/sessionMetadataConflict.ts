export const SESSION_METADATA_CONFLICT_CODE = "SESSION_METADATA_CONFLICT" as const;

export class SessionMetadataConflictError extends Error {
  readonly code = SESSION_METADATA_CONFLICT_CODE;
  readonly currentRevision?: number;
  constructor(message: string, currentRevision?: number) {
    super(message);
    this.name = "SessionMetadataConflictError";
    this.currentRevision = currentRevision;
  }
}

export function isSessionMetadataConflictError(
  error: unknown,
): error is SessionMetadataConflictError {
  return (
    error instanceof SessionMetadataConflictError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === SESSION_METADATA_CONFLICT_CODE)
  );
}
