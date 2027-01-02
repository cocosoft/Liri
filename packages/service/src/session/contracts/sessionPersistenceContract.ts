/**
 * 阶段 P1（2026-12-22）：会话持久化端口与会话句柄契约（冻结）。
 *
 * 新内核实现须满足：
 * - 单写者句柄（同一会话同 generation 只允许一个写句柄，冲突抛 SessionAlreadyOwnedError）；
 * - 只读句柄永不改盘；
 * - 未知事件/未来格式 fail-closed（SessionFormatUnsupportedError）；
 * - 关闭后句柄不可再写（SessionReadOnlyError）。
 *
 * 本文件仅冻结契约与失败语义，不绑定旧存储实现。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { LiriEvent, LiriEventType } from '../types/events';
import type { SessionInvariantViolation } from '../state/sessionInvariant';

/** 2026-12-25：v2 生产默认代（v1 通过默认迁移链只读内存迁移 / 写打开发布 v2 文件） */
export const SESSION_FORMAT_GENERATION = 2 as const;

export type SessionFormatGeneration = number;

/**
 * 方向化格式失败分类：稳定错误码仍为 SESSION_FORMAT_UNSUPPORTED，
 * 调用方/运维按 kind 区分未来格式、缺失/损坏、未知事件、seq 缺口、manifest 不一致等。
 */
export const SESSION_FORMAT_ERROR_KIND = {
  generic: 'format-unsupported',
  missingFormat: 'missing-format',
  invalidFormat: 'invalid-format',
  futureFormat: 'future-format',
  corruptEvent: 'corrupt-event',
  unknownEvent: 'unknown-event',
  unsupportedSchema: 'unsupported-schema',
  seqGap: 'seq-gap',
  manifestMismatch: 'manifest-mismatch',
  sourceDrift: 'source-drift',
  migrationConfig: 'migration-config',
  eventTooLarge: 'event-too-large',
  targetConflict: 'target-conflict',
  invariantViolation: 'invariant-violation',
} as const;

export type SessionFormatErrorKind =
  (typeof SESSION_FORMAT_ERROR_KIND)[keyof typeof SESSION_FORMAT_ERROR_KIND];

export class SessionAlreadyOwnedError extends AppError {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `session already owned by another writer: ${sessionId}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'SESSION_ALREADY_OWNED',
      { sessionId }
    );
    this.name = 'SessionAlreadyOwnedError';
    this.sessionId = sessionId;
  }
}

export class SessionReadOnlyError extends AppError {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `session handle is read-only: ${sessionId}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'SESSION_READ_ONLY',
      { sessionId }
    );
    this.name = 'SessionReadOnlyError';
    this.sessionId = sessionId;
  }
}

export class SessionFormatUnsupportedError extends AppError {
  readonly reason: string;
  readonly kind: SessionFormatErrorKind;
  override readonly cause?: unknown;
  constructor(
    reason: string,
    kindOrOptions:
      | SessionFormatErrorKind
      | {
          kind?: SessionFormatErrorKind;
          cause?: unknown;
        } = SESSION_FORMAT_ERROR_KIND.generic
  ) {
    const options =
      typeof kindOrOptions === 'string'
        ? { kind: kindOrOptions }
        : kindOrOptions;
    const kind = options.kind ?? SESSION_FORMAT_ERROR_KIND.generic;
    super(
      `session format unsupported: ${reason}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'SESSION_FORMAT_UNSUPPORTED',
      { reason, kind }
    );
    this.name = 'SessionFormatUnsupportedError';
    this.reason = reason;
    this.kind = kind;
    this.cause = options.cause;
  }
}

export class SessionNotFoundError extends AppError {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `session not found: ${sessionId}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.LOW,
      'SESSION_NOT_FOUND',
      { sessionId }
    );
    this.name = 'SessionNotFoundError';
    this.sessionId = sessionId;
  }
}

export interface SessionAppendSuccess {
  ok: true;
  seq: number;
}

export interface SessionAppendFailure {
  ok: false;
  code:
    | 'SESSION_READ_ONLY'
    | 'SESSION_INVARIANT_VIOLATION'
    | 'SESSION_WRITE_FAILED'
    | 'SESSION_OWNERSHIP_LOST'
    | 'IO_ERROR';
  message: string;
  /** `SESSION_INVARIANT_VIOLATION` 时的结构化违规详情（诊断用） */
  violation?: SessionInvariantViolation;
}

export type SessionAppendResult = SessionAppendSuccess | SessionAppendFailure;

export interface SessionEventInput<T extends LiriEventType = LiriEventType> {
  type: T;
  time: number;
  data: LiriEvent<T>['data'];
  schemaVersion?: LiriEvent<T>['schemaVersion'];
  sourceEventSeqs?: number[];
  /** 迁移来源标记（如 legacy-messages-jsonl）；旧内核直写省略 */
  provenance?: string;
  /** 迁移历史是否存在有损（坏行/跳过/转换失败）；无损迁移为 false 或省略 */
  lossy?: boolean;
}

export interface SessionHandle {
  readonly sessionId: string;
  readonly generation: SessionFormatGeneration;
  append(event: SessionEventInput): Promise<SessionAppendResult>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface SessionReader {
  readonly sessionId: string;
  readonly generation: SessionFormatGeneration;
  readAll(): AsyncIterable<LiriEvent>;
  /** 可选：读取已验证连续前缀切片（offset/length 非法时拒绝；绝不返回撕裂尾部） */
  read?(offset?: number, length?: number): Promise<LiriEvent[]>;
  close(): Promise<void>;
}

export interface SessionSummaryView {
  sessionId: string;
  generation: SessionFormatGeneration;
  lastSeq: number;
}

export interface SessionStatView extends SessionSummaryView {
  sizeBytes?: number;
}

export interface SessionPersistencePort {
  openForWrite(
    sessionId: string,
    options?: { create?: boolean }
  ): Promise<SessionHandle>;
  openReadOnly(sessionId: string): Promise<SessionReader>;
  delete(sessionId: string): Promise<void>;
  list(): Promise<SessionSummaryView[]>;
  /** 可选：只读 stat 快照（generation/lastSeq/可选 sizeBytes），不读取正文 */
  stat?(sessionId: string): Promise<SessionStatView>;
  /** 可选：在会话独占写租约内执行维护操作（活跃 writer 存在时拒绝） */
  withSessionWriteLease?<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T>;
}
