/**
 * Office 共享编辑草稿会话服务（Phase 1A）。
 *
 * - 人/AI 的编辑都作用于同一份受管草稿（`<output>/.office-drafts/<sessionId>/`）；
 * - 原文件在 commit 前只读不写；commit 复用 ExecutionGuardian 原子写 + 历史备份；
 * - 会话内串行、乐观 revision、外部文件指纹冲突检测、undo 快照、TTL 清理；
 * - 具体 OOXML 编辑复用现有 OfficeEditTool（原生回退 / officecli），不重复实现编辑算法。
 */
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { isPathWithin, resolveOutputDir } from '@openliri/infra/environment';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import {
  getPdfFormFieldsBuffer,
  getPdfPageCount,
  type PdfFormFieldInfo,
} from '@openliri/infra/media/doc/pdfPageOperations';
import {
  applyPdfEditOperation,
  isPdfOverlayOperation,
  mergePdfOverlayOperation,
  pdfOverlayPageNumber,
} from '@openliri/office-pdf/edit/PdfEditOperations';
import type {
  Tool,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  captureFileFingerprint,
  isSameFileFingerprint,
  sha256OfBuffer,
  type FileFingerprint,
} from '../execution/FileFingerprint';
import { ExecutionGuardian } from '../execution/ExecutionGuardian';
import {
  resolveOfficeHistoryRoot,
  sanitizeHistorySegment,
} from '../execution/OfficeHistoryStore';
import {
  formatOfficeChangeSummary,
  type OfficeChangeSummary,
} from './OfficeEditDiff';
import {
  createOfficeEditTool,
  type OfficeEditToolDeps,
} from './OfficeEditTool';

const EDIT_FORMATS = new Set(['.docx', '.xlsx', '.pptx', '.pdf']);
const READ_ONLY_OPS = new Set(['get', 'query', 'validate', 'view', 'help']);
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const SESSION_FILE = '.session.json';
const DRAFT_DIR = '.office-drafts';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type OfficeEditOrigin = 'user' | 'ai';
export type OfficeEditSessionStatus =
  | 'active'
  | 'committed'
  | 'discarded'
  | 'conflict';

/** Office 编辑会话状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const OFFICE_EDIT_SESSION_TRANSITIONS: Record<
  OfficeEditSessionStatus,
  OfficeEditSessionStatus[]
> = {
  active: ['committed', 'discarded', 'conflict'],
  committed: [],
  discarded: [],
  conflict: ['committed', 'discarded'],
};

export type OfficeEditSessionErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_ACCESS_DENIED'
  | 'REVISION_CONFLICT'
  | 'FILE_CHANGED'
  | 'DRAFT_VALIDATION_FAILED'
  | 'EDIT_FAILED'
  | 'LEGACY_OVERLAYS_UNSUPPORTED'
  | 'COMMIT_FAILED';

export class OfficeEditSessionError extends AppError {
  override code: OfficeEditSessionErrorCode;
  currentRevision?: number;

  constructor(
    code: OfficeEditSessionErrorCode,
    message: string,
    currentRevision?: number
  ) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.MEDIUM, code);
    this.name = 'OfficeEditSessionError';
    this.code = code;
    if (currentRevision !== undefined) this.currentRevision = currentRevision;
  }
}

export interface OfficeEditOperationRecord {
  revision: number;
  origin: OfficeEditOrigin;
  op: string;
  summary: string;
  timestamp: number;
  changeSummary?: OfficeChangeSummary;
  reference?: string;
  sourceToolUseId?: string;
  /** PDF 会话保留的原始操作参数（用于叠加对象重建/编辑） */
  rawOperation?: Record<string, unknown>;
  /** PDF 叠加对象更新/删除操作指向的原始叠加 revision */
  overlayTargetRevision?: number;
}

export interface OfficePdfOverlayInfo {
  /** 原始叠加操作 revision（update_overlay / delete_overlay 以此为目标） */
  revision: number;
  action: string;
  summary: string;
  page: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  color?: string;
  opacity?: number;
  fontSize?: number;
  rotation?: number;
  imagePath?: string;
  borderWidth?: number;
  borderColor?: string;
  fillColor?: string;
  bold?: boolean;
  textAlign?: string;
  annotationType?: string;
  borderRadius?: number;
  borderStyle?: string;
  textShadow?: boolean;
  textStroke?: boolean;
  textShadowColor?: string;
  textShadowOffset?: number;
  textShadowAngle?: number;
  textStrokeColor?: string;
  textStrokeWidth?: number;
  gradientStartColor?: string;
  gradientEndColor?: string;
  reference?: string;
}

export interface OfficeEditRedoRecord {
  revision: number;
  operation: OfficeEditOperationRecord;
  snapshotPath: string;
}

export interface OfficeEditSession {
  id: string;
  filePath: string;
  fileName: string;
  format: 'docx' | 'xlsx' | 'pptx' | 'pdf';
  baseFingerprint: FileFingerprint;
  draftPath: string;
  /** 相对输出目录的草稿路径（前端经 /v1/doc/download 读取草稿预览） */
  draftRelativePath: string;
  revision: number;
  status: OfficeEditSessionStatus;
  createdAt: number;
  updatedAt: number;
  operations: OfficeEditOperationRecord[];
  /** 撤销后的可重做记录（新编辑会清空） */
  redoStack: OfficeEditRedoRecord[];
}

export interface OfficeEditOperationInput {
  origin: OfficeEditOrigin;
  operation: Record<string, unknown>;
  /** 可选：人/AI 当前锚点；用于结果定位（当前返回 operation 自带 reference） */
  anchor?: Record<string, unknown>;
  expectedRevision: number;
  sourceToolUseId?: string;
}

export interface OfficeEditOperationResult {
  sessionId: string;
  revision: number;
  applied: boolean;
  undone?: boolean;
  redone?: boolean;
  changeSummary?: OfficeChangeSummary;
  reference?: string;
  output?: string;
}

export interface OfficeEditCommitOptions {
  /** overwrite=发布覆盖原文件（默认）；copy=另存副本（原文件不变，冲突时也可用） */
  mode?: 'overwrite' | 'copy';
  /** copy 模式可选文件名（仅文件名，落在输出目录内） */
  filename?: string;
}

export interface OfficeEditCommitResult {
  sessionId: string;
  revision: number;
  filePath: string;
  mode: 'overwrite' | 'copy';
  savedAsCopy: boolean;
  originalFilePath: string;
  historyEntryId?: string;
  beforeSha256: string | null;
  afterSha256: string;
}

export interface OfficeEditSessionServiceOptions {
  resolveOutputDir?: () => string;
  /** 传给底层 OfficeEditTool 的依赖（测试可注入 runner/isAvailable）；不传 session 端口避免递归 */
  editDeps?: Omit<OfficeEditToolDeps, 'sessionToolPort'>;
  now?: () => number;
  idFactory?: () => string;
  ttlMs?: number;
  draftRoot?: (outputDir: string) => string;
}

function cloneSession(session: OfficeEditSession): OfficeEditSession {
  return JSON.parse(JSON.stringify(session)) as OfficeEditSession;
}

function failureMessage(result: Awaited<ReturnType<Tool['execute']>>): string {
  const data = result.data as Record<string, unknown> | undefined;
  const fromData =
    data && typeof data['error'] === 'string' ? data['error'] : '';
  if (fromData) return fromData;
  if (typeof result.errorOutput === 'string' && result.errorOutput.trim()) {
    return result.errorOutput.trim();
  }
  if (typeof result.output === 'string' && result.output.trim()) {
    return result.output.trim().split('\n')[0]!;
  }
  return '编辑草稿失败';
}

export class OfficeEditSessionService {
  private readonly sessions = new Map<string, OfficeEditSession>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private rawTool: Tool | null = null;

  constructor(private readonly options: OfficeEditSessionServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  private outputDir(): string {
    return (
      this.options.resolveOutputDir?.() ??
      this.options.editDeps?.resolveOutputDir?.() ??
      resolveOutputDir()
    );
  }

  private draftRootDir(): string {
    return (
      this.options.draftRoot?.(this.outputDir()) ??
      join(this.outputDir(), DRAFT_DIR)
    );
  }

  private sessionDir(id: string): string {
    return join(this.draftRootDir(), id);
  }

  private getRawTool(): Tool {
    if (!this.rawTool) {
      this.rawTool = createOfficeEditTool({
        ...this.options.editDeps,
        resolveOutputDir: () => this.outputDir(),
      });
    }
    return this.rawTool;
  }

  private async withLock<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const chained = previous.then(() => gate);
    this.locks.set(sessionId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(sessionId) === chained) {
        this.locks.delete(sessionId);
      }
    }
  }

  private persist(session: OfficeEditSession): void {
    const dir = dirname(session.draftPath);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, SESSION_FILE);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf-8');
    renameSync(tmp, file);
  }

  private loadFromDisk(id: string): OfficeEditSession | null {
    if (!SESSION_ID_RE.test(id)) return null;
    const file = join(this.sessionDir(id), SESSION_FILE);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return null;
      const session = parsed as OfficeEditSession;
      if (
        session.id !== id ||
        typeof session.filePath !== 'string' ||
        typeof session.draftPath !== 'string' ||
        typeof session.draftRelativePath !== 'string' ||
        typeof session.fileName !== 'string' ||
        typeof session.revision !== 'number' ||
        !Array.isArray(session.operations)
      ) {
        return null;
      }
      if (!Array.isArray(session.redoStack)) session.redoStack = [];
      if (!isPathWithin(this.draftRootDir(), session.draftPath)) return null;
      return session;
    } catch {
      return null;
    }
  }

  private getMutable(id: string): OfficeEditSession | null {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    const loaded = this.loadFromDisk(id);
    if (loaded) this.sessions.set(id, loaded);
    return loaded;
  }

  private requireSession(id: string): OfficeEditSession {
    if (!SESSION_ID_RE.test(id)) {
      throw new OfficeEditSessionError('SESSION_NOT_FOUND', '编辑会话不存在');
    }
    const session = this.getMutable(id);
    if (!session) {
      throw new OfficeEditSessionError('SESSION_NOT_FOUND', '编辑会话不存在');
    }
    return session;
  }

  async get(sessionId: string): Promise<OfficeEditSession | null> {
    const session = this.getMutable(sessionId);
    if (!session) return null;
    if (session.status === 'active') {
      try {
        this.assertBaseUnchanged(session);
      } catch {
        // @ignore-catch — assertBaseUnchanged 已把会话置为 conflict 并持久化；此处仅返回最新状态
      }
    }
    return cloneSession(session);
  }

  /** 读取当前 PDF 草稿的 AcroForm 字段清单（仅 PDF 会话支持） */
  async getPdfFormFields(sessionId: string): Promise<PdfFormFieldInfo[]> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.format !== 'pdf') {
        throw new OfficeEditSessionError(
          'UNSUPPORTED_FORMAT',
          '仅 PDF 编辑会话支持读取表单字段',
          session.revision
        );
      }
      if (!existsSync(session.draftPath)) {
        throw new OfficeEditSessionError(
          'DRAFT_VALIDATION_FAILED',
          '草稿文件不存在，无法读取表单字段',
          session.revision
        );
      }
      try {
        return await getPdfFormFieldsBuffer(readFileSync(session.draftPath));
      } catch (err) {
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          `读取 PDF 表单字段失败：${err instanceof Error ? err.message : String(err)}`,
          session.revision
        );
      }
    });
  }

  /** 直接读取输出目录内原始 PDF 的 AcroForm 字段（不创建草稿会话） */
  async getPdfFormFieldsByPath(filePath: string): Promise<PdfFormFieldInfo[]> {
    const source = resolve(filePath);
    if (!existsSync(source) || !statSync(source).isFile()) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        `文件不存在：${source}`
      );
    }
    const outputDir = this.outputDir();
    if (!isPathWithin(outputDir, source)) {
      throw new OfficeEditSessionError(
        'FILE_ACCESS_DENIED',
        '仅允许读取输出目录内的 PDF 文件'
      );
    }
    if (extname(source).toLowerCase() !== '.pdf') {
      throw new OfficeEditSessionError(
        'UNSUPPORTED_FORMAT',
        '仅 PDF 文件支持读取表单字段'
      );
    }
    try {
      return await getPdfFormFieldsBuffer(readFileSync(source));
    } catch (err) {
      throw new OfficeEditSessionError(
        'EDIT_FAILED',
        `读取 PDF 表单字段失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private legacyPdfOverlayRevisions(session: OfficeEditSession): number[] {
    return session.operations
      .filter(
        (record) =>
          !record.rawOperation &&
          record.overlayTargetRevision === undefined &&
          isPdfOverlayOperation({ action: record.op })
      )
      .map((record) => record.revision);
  }

  private assertNoLegacyPdfOverlays(session: OfficeEditSession): void {
    const legacyRevisions = this.legacyPdfOverlayRevisions(session);
    if (legacyRevisions.length === 0) return;
    throw new OfficeEditSessionError(
      'LEGACY_OVERLAYS_UNSUPPORTED',
      `检测到旧版 PDF 叠加操作（历史 #${legacyRevisions[0]} 等）缺少原始参数，无法单独编辑叠加对象；可撤销回退到旧操作之前，或基于当前草稿重建会话`,
      session.revision
    );
  }

  private resolvePdfOverlayStates(session: OfficeEditSession): Map<
    number,
    {
      record: OfficeEditOperationRecord;
      raw: Record<string, unknown>;
      deleted: boolean;
    }
  > {
    const states = new Map<
      number,
      {
        record: OfficeEditOperationRecord;
        raw: Record<string, unknown>;
        deleted: boolean;
      }
    >();
    for (const record of session.operations) {
      if (record.overlayTargetRevision !== undefined) {
        const target = record.overlayTargetRevision;
        const current = states.get(target);
        if (!current) continue;
        if (record.op === 'delete_overlay') {
          states.set(target, { ...current, deleted: true });
        } else if (
          record.rawOperation &&
          isPdfOverlayOperation(record.rawOperation)
        ) {
          states.set(target, {
            ...current,
            raw: { ...record.rawOperation },
            deleted: false,
          });
        }
        continue;
      }
      if (record.rawOperation && isPdfOverlayOperation(record.rawOperation)) {
        states.set(record.revision, {
          record,
          raw: { ...record.rawOperation },
          deleted: false,
        });
      }
    }
    return states;
  }

  private pdfOverlayInfo(
    revision: number,
    record: OfficeEditOperationRecord,
    raw: Record<string, unknown>
  ): OfficePdfOverlayInfo {
    const numOf = (keys: string[]): number | undefined => {
      for (const key of keys) {
        const value = raw[key];
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (
          typeof value === 'string' &&
          value.trim() &&
          Number.isFinite(Number(value))
        ) {
          return Number(value);
        }
      }
      return undefined;
    };
    const action =
      typeof raw['action'] === 'string'
        ? raw['action']
        : typeof raw['op'] === 'string'
          ? raw['op']
          : 'overlay';
    const x = numOf(['x']);
    const y = numOf(['y']);
    const width = numOf(['width']);
    const height = numOf(['height']);
    const opacity = numOf(['opacity']);
    const fontSize = numOf(['font_size', 'fontSize']);
    const rotation = numOf(['rotation']);
    const text = typeof raw['text'] === 'string' ? raw['text'] : undefined;
    const color = typeof raw['color'] === 'string' ? raw['color'] : undefined;
    const imagePath =
      typeof raw['image_path'] === 'string'
        ? raw['image_path']
        : typeof raw['imagePath'] === 'string'
          ? raw['imagePath']
          : undefined;
    const borderWidth = numOf(['border_width', 'borderWidth']);
    const borderRadius = numOf(['border_radius', 'borderRadius']);
    const borderStyle =
      typeof raw['border_style'] === 'string'
        ? raw['border_style']
        : typeof raw['borderStyle'] === 'string'
          ? raw['borderStyle']
          : undefined;
    const borderColor =
      typeof raw['border_color'] === 'string'
        ? raw['border_color']
        : typeof raw['borderColor'] === 'string'
          ? raw['borderColor']
          : undefined;
    const fillColor =
      typeof raw['fill_color'] === 'string'
        ? raw['fill_color']
        : typeof raw['fillColor'] === 'string'
          ? raw['fillColor']
          : undefined;
    const bold = typeof raw['bold'] === 'boolean' ? raw['bold'] : undefined;
    const textAlign =
      typeof raw['text_align'] === 'string'
        ? raw['text_align']
        : typeof raw['textAlign'] === 'string'
          ? raw['textAlign']
          : undefined;
    const annotationType =
      typeof raw['annotation_type'] === 'string'
        ? raw['annotation_type']
        : typeof raw['type'] === 'string'
          ? raw['type']
          : typeof raw['kind'] === 'string'
            ? raw['kind']
            : undefined;
    const textShadow =
      typeof raw['text_shadow'] === 'boolean'
        ? raw['text_shadow']
        : typeof raw['textShadow'] === 'boolean'
          ? raw['textShadow']
          : undefined;
    const textStroke =
      typeof raw['text_stroke'] === 'boolean'
        ? raw['text_stroke']
        : typeof raw['textStroke'] === 'boolean'
          ? raw['textStroke']
          : undefined;
    const textShadowColor =
      typeof raw['text_shadow_color'] === 'string'
        ? raw['text_shadow_color']
        : typeof raw['textShadowColor'] === 'string'
          ? raw['textShadowColor']
          : undefined;
    const textShadowOffset = numOf(['text_shadow_offset', 'textShadowOffset']);
    const textShadowAngle = numOf(['text_shadow_angle', 'textShadowAngle']);
    const textStrokeColor =
      typeof raw['text_stroke_color'] === 'string'
        ? raw['text_stroke_color']
        : typeof raw['textStrokeColor'] === 'string'
          ? raw['textStrokeColor']
          : undefined;
    const textStrokeWidth = numOf(['text_stroke_width', 'textStrokeWidth']);
    const gradientStartColor =
      typeof raw['gradient_start_color'] === 'string'
        ? raw['gradient_start_color']
        : typeof raw['gradientStartColor'] === 'string'
          ? raw['gradientStartColor']
          : undefined;
    const gradientEndColor =
      typeof raw['gradient_end_color'] === 'string'
        ? raw['gradient_end_color']
        : typeof raw['gradientEndColor'] === 'string'
          ? raw['gradientEndColor']
          : undefined;
    return {
      revision,
      action,
      summary: record.summary,
      page: pdfOverlayPageNumber(raw),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(opacity !== undefined ? { opacity } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
      ...(rotation !== undefined ? { rotation } : {}),
      ...(imagePath !== undefined ? { imagePath } : {}),
      ...(borderWidth !== undefined ? { borderWidth } : {}),
      ...(borderColor !== undefined ? { borderColor } : {}),
      ...(fillColor !== undefined ? { fillColor } : {}),
      ...(bold !== undefined ? { bold } : {}),
      ...(textAlign !== undefined ? { textAlign } : {}),
      ...(annotationType !== undefined ? { annotationType } : {}),
      ...(borderRadius !== undefined ? { borderRadius } : {}),
      ...(borderStyle !== undefined ? { borderStyle } : {}),
      ...(textShadow !== undefined ? { textShadow } : {}),
      ...(textStroke !== undefined ? { textStroke } : {}),
      ...(textShadowColor !== undefined ? { textShadowColor } : {}),
      ...(textShadowOffset !== undefined ? { textShadowOffset } : {}),
      ...(textShadowAngle !== undefined ? { textShadowAngle } : {}),
      ...(textStrokeColor !== undefined ? { textStrokeColor } : {}),
      ...(textStrokeWidth !== undefined ? { textStrokeWidth } : {}),
      ...(gradientStartColor !== undefined ? { gradientStartColor } : {}),
      ...(gradientEndColor !== undefined ? { gradientEndColor } : {}),
      ...(record.reference ? { reference: record.reference } : {}),
    };
  }

  /** 列出 PDF 会话中当前仍存在的叠加对象（可据此 update_overlay / delete_overlay） */
  async listPdfOverlays(sessionId: string): Promise<OfficePdfOverlayInfo[]> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.format !== 'pdf') {
        throw new OfficeEditSessionError(
          'UNSUPPORTED_FORMAT',
          '仅 PDF 编辑会话支持叠加对象列表',
          session.revision
        );
      }
      this.assertNoLegacyPdfOverlays(session);
      const states = this.resolvePdfOverlayStates(session);
      return [...states.entries()]
        .filter(([, state]) => !state.deleted)
        .map(([revision, state]) =>
          this.pdfOverlayInfo(revision, state.record, state.raw)
        )
        .sort((a, b) => a.revision - b.revision);
    });
  }

  private async replayPdfOperationsForOverlay(
    session: OfficeEditSession,
    states: Map<
      number,
      {
        record: OfficeEditOperationRecord;
        raw: Record<string, unknown>;
        deleted: boolean;
      }
    >
  ): Promise<Buffer> {
    const baseSnapshot = this.snapshotPath(session, 0);
    if (!existsSync(baseSnapshot)) {
      throw new OfficeEditSessionError(
        'EDIT_FAILED',
        '缺少草稿初始快照，无法重建草稿以编辑叠加对象',
        session.revision
      );
    }
    let buffer: Buffer = readFileSync(baseSnapshot);
    const options = {
      allowedRoots: [this.outputDir()],
      primaryFilePath: session.filePath,
    };
    for (const record of session.operations) {
      if (record.overlayTargetRevision !== undefined) continue;
      const raw = record.rawOperation;
      if (!raw) {
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          `草稿历史 #${record.revision} 缺少原始操作参数，无法重建草稿以编辑叠加对象`,
          session.revision
        );
      }
      let operationToApply = raw;
      if (isPdfOverlayOperation(raw)) {
        const state = states.get(record.revision);
        if (state?.deleted) continue;
        if (state) operationToApply = state.raw;
      }
      try {
        buffer = (
          await applyPdfEditOperation(buffer, operationToApply, options)
        ).buffer;
      } catch (err) {
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          `重建草稿失败（历史 #${record.revision}）：${err instanceof Error ? err.message : String(err)}`,
          session.revision
        );
      }
    }
    return buffer;
  }

  private async applyPdfOverlayMutation(
    session: OfficeEditSession,
    operation: Record<string, unknown>,
    actionRaw: 'update_overlay' | 'delete_overlay'
  ): Promise<
    Awaited<ReturnType<typeof applyPdfEditOperation>> & {
      storedRawOperation?: Record<string, unknown>;
      overlayTargetRevision: number;
    }
  > {
    const rawTarget =
      operation['target_revision'] ?? operation['targetRevision'];
    const targetRevision =
      typeof rawTarget === 'number' && Number.isInteger(rawTarget)
        ? rawTarget
        : typeof rawTarget === 'string' && /^\d+$/.test(rawTarget.trim())
          ? Number(rawTarget.trim())
          : Number.NaN;
    if (!Number.isInteger(targetRevision) || targetRevision < 1) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        'target_revision 必填且必须为正整数',
        session.revision
      );
    }
    this.assertNoLegacyPdfOverlays(session);
    const states = this.resolvePdfOverlayStates(session);
    const target = states.get(targetRevision);
    if (!target || target.deleted) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        `PDF 叠加对象不存在或已删除：#${targetRevision}`,
        session.revision
      );
    }
    const nextStates = new Map(states);
    if (actionRaw === 'update_overlay') {
      const patch: Record<string, unknown> = { ...operation };
      delete patch['action'];
      delete patch['op'];
      delete patch['target_revision'];
      delete patch['targetRevision'];
      delete patch['file_path'];
      delete patch['filepath'];
      delete patch['editSessionId'];
      const merged = mergePdfOverlayOperation(target.raw, patch);
      if (JSON.stringify(merged) === JSON.stringify(target.raw)) {
        throw new OfficeEditSessionError(
          'INVALID_ARGUMENT',
          '没有可更新的叠加对象参数',
          session.revision
        );
      }
      nextStates.set(targetRevision, { ...target, raw: merged });
      const buffer = await this.replayPdfOperationsForOverlay(
        session,
        nextStates
      );
      return {
        buffer,
        summary: `更新 PDF 叠加对象 #${targetRevision}`,
        pageCount: await getPdfPageCount(buffer),
        referencePage: pdfOverlayPageNumber(merged),
        storedRawOperation: merged,
        overlayTargetRevision: targetRevision,
      };
    }
    nextStates.set(targetRevision, { ...target, deleted: true });
    const buffer = await this.replayPdfOperationsForOverlay(
      session,
      nextStates
    );
    return {
      buffer,
      summary: `删除 PDF 叠加对象 #${targetRevision}`,
      pageCount: await getPdfPageCount(buffer),
      referencePage: pdfOverlayPageNumber(target.raw),
      overlayTargetRevision: targetRevision,
    };
  }

  findActiveByFile(filePath: string): OfficeEditSession | null {
    const target = resolve(filePath);
    let matched: OfficeEditSession | null = null;
    for (const session of this.sessions.values()) {
      if (session.status !== 'active') continue;
      if (resolve(session.filePath) !== target) continue;
      if (!matched || session.updatedAt > matched.updatedAt) matched = session;
    }
    return matched ? cloneSession(matched) : null;
  }

  async create(filePath: string): Promise<OfficeEditSession> {
    // 机会式清理过期草稿（含 App 重启后遗留的隐藏草稿目录）
    await this.cleanupExpired();
    const source = resolve(filePath);
    if (!existsSync(source) || !statSync(source).isFile()) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        `文件不存在：${source}`
      );
    }
    const outputDir = this.outputDir();
    if (!isPathWithin(outputDir, source)) {
      throw new OfficeEditSessionError(
        'FILE_ACCESS_DENIED',
        '仅允许编辑输出目录内的 Office 文档'
      );
    }
    const ext = extname(source).toLowerCase();
    if (!EDIT_FORMATS.has(ext)) {
      throw new OfficeEditSessionError(
        'UNSUPPORTED_FORMAT',
        `仅支持编辑 docx/xlsx/pptx/pdf，收到：${ext || '(无扩展名)'}`
      );
    }
    const existing = this.findActiveByFile(source);
    if (existing) return existing;

    let id = this.options.idFactory?.() ?? randomUUID();
    if (!SESSION_ID_RE.test(id)) {
      throw new OfficeEditSessionError('INVALID_ARGUMENT', '会话 id 非法');
    }
    const sessions = Array.from(this.sessions.values()).length;
    if (this.sessions.has(id) || existsSync(this.sessionDir(id))) {
      id = `${id}-${sessions + 1}`;
    }
    const draftDir = this.sessionDir(id);
    const draftPath = join(draftDir, basename(source));
    const draftRelativePath = relative(this.outputDir(), draftPath).replace(
      /\\/g,
      '/'
    );
    const now = this.now();
    let baseFingerprint: FileFingerprint;
    try {
      baseFingerprint = captureFileFingerprint(source);
      mkdirSync(draftDir, { recursive: true });
      copyFileSync(source, draftPath);
    } catch (err) {
      rmSync(draftDir, { recursive: true, force: true });
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        `创建编辑草稿失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
    const session: OfficeEditSession = {
      id,
      filePath: source,
      fileName: basename(source),
      format: ext.slice(1) as 'docx' | 'xlsx' | 'pptx' | 'pdf',
      baseFingerprint,
      draftPath,
      draftRelativePath,
      revision: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      operations: [],
      redoStack: [],
    };
    this.sessions.set(id, session);
    this.persist(session);
    return cloneSession(session);
  }

  private assertBaseUnchanged(session: OfficeEditSession): void {
    let current: FileFingerprint;
    try {
      current = captureFileFingerprint(session.filePath);
    } catch {
      session.status = 'conflict';
      session.updatedAt = this.now();
      this.persist(session);
      throw new OfficeEditSessionError(
        'FILE_CHANGED',
        '原文件已被删除或移动，无法继续编辑草稿'
      );
    }
    if (!isSameFileFingerprint(session.baseFingerprint, current)) {
      session.status = 'conflict';
      session.updatedAt = this.now();
      this.persist(session);
      throw new OfficeEditSessionError(
        'FILE_CHANGED',
        '原文件已被外部程序修改，请放弃草稿或基于最新文件重新创建会话'
      );
    }
  }

  private snapshotDir(session: OfficeEditSession): string {
    return join(dirname(session.draftPath), 'snapshots');
  }

  private snapshotPath(session: OfficeEditSession, revision: number): string {
    return join(
      this.snapshotDir(session),
      `${revision}${extname(session.draftPath)}`
    );
  }

  private cleanupDraftFiles(session: OfficeEditSession): void {
    rmSync(dirname(session.draftPath), { recursive: true, force: true });
    try {
      const historyRoot = resolveOfficeHistoryRoot(this.outputDir());
      rmSync(join(historyRoot, sanitizeHistorySegment(`draft:${session.id}`)), {
        recursive: true,
        force: true,
      });
    } catch {
      // best-effort
    }
  }

  private async applyLocked(
    session: OfficeEditSession,
    input: OfficeEditOperationInput
  ): Promise<{
    result: OfficeEditOperationResult;
    toolResult: Awaited<ReturnType<Tool['execute']>>;
  }> {
    if (session.status !== 'active') {
      throw new OfficeEditSessionError(
        session.status === 'conflict' ? 'FILE_CHANGED' : 'EDIT_FAILED',
        `编辑会话当前状态不可编辑：${session.status}`,
        session.revision
      );
    }
    if (
      !Number.isInteger(input.expectedRevision) ||
      input.expectedRevision !== session.revision
    ) {
      throw new OfficeEditSessionError(
        'REVISION_CONFLICT',
        `草稿版本已变化：期望 ${input.expectedRevision}，当前 ${session.revision}`,
        session.revision
      );
    }
    if (!input.origin || (input.origin !== 'user' && input.origin !== 'ai')) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        'origin 必须是 user 或 ai'
      );
    }
    const operation =
      input.operation &&
      typeof input.operation === 'object' &&
      !Array.isArray(input.operation)
        ? input.operation
        : null;
    if (!operation) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        'operation 必须是对象'
      );
    }
    const opRawValue =
      typeof operation['op'] === 'string'
        ? operation['op']
        : typeof operation['action'] === 'string'
          ? operation['action']
          : undefined;
    const opRaw = opRawValue;
    if (
      typeof opRaw !== 'string' ||
      (session.format !== 'pdf' && READ_ONLY_OPS.has(opRaw))
    ) {
      throw new OfficeEditSessionError(
        'INVALID_ARGUMENT',
        `会话操作必须是可写编辑动作：${String(opRaw)}`
      );
    }
    this.assertBaseUnchanged(session);

    const snapshot = this.snapshotPath(session, session.revision);
    mkdirSync(dirname(snapshot), { recursive: true });
    copyFileSync(session.draftPath, snapshot);

    let toolResult: Awaited<ReturnType<Tool['execute']>>;
    let storedRawOperation: Record<string, unknown> | undefined;
    let storedOverlayTargetRevision: number | undefined;
    let appliedOpName: string | undefined;
    if (session.format === 'pdf') {
      const beforeBytes = statSync(session.draftPath).size;
      let pdfResult: Awaited<ReturnType<typeof applyPdfEditOperation>>;
      const actionRaw = opRaw.toLowerCase();
      try {
        if (actionRaw === 'update_overlay' || actionRaw === 'delete_overlay') {
          const mutation = await this.applyPdfOverlayMutation(
            session,
            operation,
            actionRaw
          );
          pdfResult = mutation;
          storedRawOperation = mutation.storedRawOperation;
          storedOverlayTargetRevision = mutation.overlayTargetRevision;
          appliedOpName = actionRaw;
        } else {
          pdfResult = await applyPdfEditOperation(
            readFileSync(session.draftPath),
            operation,
            {
              allowedRoots: [this.outputDir()],
              primaryFilePath: session.filePath,
            }
          );
          storedRawOperation = pdfResult.normalizedOperation ?? {
            ...operation,
          };
          appliedOpName = opRaw;
        }
      } catch (err) {
        rmSync(snapshot, { force: true });
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          err instanceof Error ? err.message : String(err),
          session.revision
        );
      }
      try {
        const guardian = new ExecutionGuardian();
        await guardian.guardedWrite(
          'edit',
          session.draftPath,
          async (tmpPath) => {
            mkdirSync(dirname(tmpPath), { recursive: true });
            writeFileSync(tmpPath, pdfResult.buffer);
          }
        );
      } catch (err) {
        rmSync(snapshot, { force: true });
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          err instanceof Error ? err.message : String(err),
          session.revision
        );
      }
      const reference = `[[office:${session.fileName}#pdf:page=${pdfResult.referencePage ?? 1}]]`;
      const beforeBuf = readFileSync(snapshot);
      const changeSummary: OfficeChangeSummary = {
        mode: 'coarse',
        changed: true,
        summary: pdfResult.summary,
        beforeSha256: sha256OfBuffer(beforeBuf),
        afterSha256: sha256OfBuffer(pdfResult.buffer),
        beforeBytes,
        afterBytes: pdfResult.buffer.length,
      };
      toolResult = {
        status: ToolExecutionStatus.SUCCESS,
        success: true,
        data: {
          success: true,
          file: session.filePath,
          filePath: session.draftPath,
          draftPath: session.draftPath,
          draftRelativePath: session.draftRelativePath,
          editSessionId: session.id,
          op: appliedOpName ?? opRaw,
          saveMode: 'draft',
          overwritten: false,
          changeSummary,
          reference,
          filename: session.fileName,
          sizeBytes: pdfResult.buffer.length,
          title: session.fileName.replace(/\.pdf$/i, ''),
          language: 'und',
          pages: pdfResult.pageCount,
        },
        output: `PDF 草稿已更新：${pdfResult.summary}`,
        errorOutput: '',
        executionTime: 0,
        executionId: `office_edit_${Date.now()}`,
        toolName: 'office:edit',
        timestamp: Date.now(),
      } as unknown as Awaited<ReturnType<Tool['execute']>>;
    } else {
      const toolInput: Record<string, unknown> = { ...operation };
      delete toolInput['source_filepath'];
      delete toolInput['file_path'];
      delete toolInput['save_mode'];
      delete toolInput['output_path'];
      delete toolInput['overwrite'];
      toolInput['file_path'] = session.draftPath;
      toolInput['save_mode'] = 'overwrite';

      const context = {
        sessionId: `draft:${session.id}`,
        toolUseId: input.sourceToolUseId,
        policyContext: { autoApproved: true },
        options: { cwd: this.outputDir() },
      } as unknown as ToolUseContext;

      try {
        toolResult = await this.getRawTool().execute(toolInput, context);
      } catch (err) {
        // 失败保留原草稿（raw tool 原子写失败不会替换草稿），清理本轮快照
        rmSync(snapshot, { force: true });
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          err instanceof Error ? err.message : String(err),
          session.revision
        );
      }
      if (toolResult.status !== ToolExecutionStatus.SUCCESS) {
        rmSync(snapshot, { force: true });
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          failureMessage(toolResult),
          session.revision
        );
      }
    }

    const data =
      toolResult.data && typeof toolResult.data === 'object'
        ? (toolResult.data as Record<string, unknown>)
        : {};
    const changeSummary = data['changeSummary'] as
      | OfficeChangeSummary
      | undefined;
    const reference =
      typeof data['reference'] === 'string' ? data['reference'] : undefined;
    const now = this.now();
    session.revision += 1;
    session.updatedAt = now;
    // 新编辑使既有 redo 分支失效
    session.redoStack = [];
    rmSync(join(dirname(session.draftPath), 'redo'), {
      recursive: true,
      force: true,
    });
    const appliedOp = appliedOpName ?? opRaw;
    session.operations.push({
      revision: session.revision,
      origin: input.origin,
      op: appliedOp,
      summary: changeSummary?.summary ?? `${appliedOp} 已应用`,
      timestamp: now,
      ...(changeSummary ? { changeSummary } : {}),
      ...(reference ? { reference } : {}),
      ...(input.sourceToolUseId
        ? { sourceToolUseId: input.sourceToolUseId }
        : {}),
      ...(storedRawOperation ? { rawOperation: storedRawOperation } : {}),
      ...(storedOverlayTargetRevision !== undefined
        ? { overlayTargetRevision: storedOverlayTargetRevision }
        : {}),
    });
    this.persist(session);

    const summaryText = changeSummary
      ? formatOfficeChangeSummary(changeSummary)
      : `${appliedOp} 已应用`;
    const result: OfficeEditOperationResult = {
      sessionId: session.id,
      revision: session.revision,
      applied: true,
      ...(changeSummary ? { changeSummary } : {}),
      ...(reference ? { reference } : {}),
      output: [
        `已在共享草稿应用 ${appliedOp}（原文件未修改，待发布）：${session.fileName}`,
        summaryText,
        ...(reference ? [`引用：${reference}`] : []),
      ].join('\n'),
    };
    return { result, toolResult };
  }

  async applyOperation(
    sessionId: string,
    input: OfficeEditOperationInput
  ): Promise<OfficeEditOperationResult> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      const { result } = await this.applyLocked(session, input);
      return result;
    });
  }

  /**
   * 供 office:edit 工具集成：若存在活动会话，则把工具调用应用到草稿；
   * 只读操作直接读取草稿；无会话/不处理时返回 null（由调用方保持原行为）。
   */
  async applyFromTool(
    filePath: string,
    input: Record<string, unknown>,
    options?: { sourceToolUseId?: string }
  ): Promise<Awaited<ReturnType<Tool['execute']>> | null> {
    const session = this.findActiveByFile(filePath);
    if (!session) return null;
    const actionName =
      typeof input['action'] === 'string'
        ? input['action'].trim().toLowerCase()
        : '';
    if (actionName === 'list_overlays') {
      const overlays = await this.listPdfOverlays(session.id);
      return {
        status: ToolExecutionStatus.SUCCESS,
        success: true,
        data: {
          success: true,
          overlays,
          count: overlays.length,
          editSessionId: session.id,
          revision: session.revision,
          file: session.filePath,
          sourcePath: session.filePath,
          filePath: session.draftPath,
          draftPath: session.draftPath,
          draftRelativePath: session.draftRelativePath,
        },
        output: `PDF 草稿共有 ${overlays.length} 个叠加对象`,
        errorOutput: '',
        executionTime: 0,
        executionId: `office_edit_${Date.now()}`,
        toolName: 'pdf',
        timestamp: Date.now(),
      } as unknown as Awaited<ReturnType<Tool['execute']>>;
    }
    const op = typeof input['op'] === 'string' ? input['op'] : '';
    if (READ_ONLY_OPS.has(op)) {
      if (op === 'help') return null;
      const toolInput: Record<string, unknown> = {
        ...input,
        file_path: session.draftPath,
      };
      delete toolInput['save_mode'];
      const result = await this.getRawTool().execute(toolInput, {
        sessionId: `draft:${session.id}`,
        policyOptions: undefined,
      } as unknown as ToolUseContext);
      if (result.status === ToolExecutionStatus.SUCCESS) {
        const data =
          result.data && typeof result.data === 'object'
            ? { ...(result.data as Record<string, unknown>) }
            : {};
        data['sourcePath'] = session.filePath;
        data['editSessionId'] = session.id;
        data['revision'] = session.revision;
        data['draftPath'] = session.draftPath;
        data['draftRelativePath'] = session.draftRelativePath;
        return { ...result, data };
      }
      return result;
    }

    return this.withLock(session.id, async () => {
      const fresh = this.requireSession(session.id);
      const expectedRevision =
        typeof input['expected_revision'] === 'number' &&
        Number.isInteger(input['expected_revision'])
          ? (input['expected_revision'] as number)
          : fresh.revision;
      const { result, toolResult } = await this.applyLocked(fresh, {
        origin: 'ai',
        operation: input,
        expectedRevision,
        ...(options?.sourceToolUseId
          ? { sourceToolUseId: options.sourceToolUseId }
          : {}),
      });
      const baseData =
        toolResult.data && typeof toolResult.data === 'object'
          ? { ...(toolResult.data as Record<string, unknown>) }
          : {};
      delete baseData['diffRef'];
      return {
        ...toolResult,
        success: true,
        data: {
          ...baseData,
          success: true,
          sourcePath: fresh.filePath,
          filePath: fresh.draftPath,
          file: fresh.filePath,
          draftPath: fresh.draftPath,
          draftRelativePath: fresh.draftRelativePath,
          editSessionId: fresh.id,
          revision: result.revision,
          previewChanged: true,
          saveMode: 'draft',
          overwritten: false,
          ...(result.changeSummary
            ? { changeSummary: result.changeSummary }
            : {}),
          ...(result.reference ? { reference: result.reference } : {}),
        },
        output:
          result.output ??
          `已在共享草稿应用 ${String(input['op'] ?? input['action'] ?? 'edit')}（原文件未修改，待发布）`,
      };
    });
  }

  async undo(
    sessionId: string,
    expectedRevision: number
  ): Promise<OfficeEditOperationResult> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.status !== 'active') {
        throw new OfficeEditSessionError(
          session.status === 'conflict' ? 'FILE_CHANGED' : 'EDIT_FAILED',
          `编辑会话当前状态不可撤销：${session.status}`,
          session.revision
        );
      }
      if (expectedRevision !== session.revision) {
        throw new OfficeEditSessionError(
          'REVISION_CONFLICT',
          `草稿版本已变化：期望 ${expectedRevision}，当前 ${session.revision}`,
          session.revision
        );
      }
      if (session.revision <= 0 || session.operations.length === 0) {
        throw new OfficeEditSessionError(
          'INVALID_ARGUMENT',
          '没有可撤销的草稿操作'
        );
      }
      this.assertBaseUnchanged(session);
      const previousRevision = session.revision - 1;
      const snapshot = this.snapshotPath(session, previousRevision);
      if (!existsSync(snapshot)) {
        throw new OfficeEditSessionError(
          'DRAFT_VALIDATION_FAILED',
          '草稿撤销快照缺失，无法撤销'
        );
      }
      const undoneOperation = session.operations[session.operations.length - 1];
      if (!undoneOperation) {
        throw new OfficeEditSessionError(
          'INVALID_ARGUMENT',
          '没有可撤销的草稿操作'
        );
      }
      const redoDir = join(dirname(session.draftPath), 'redo');
      mkdirSync(redoDir, { recursive: true });
      const redoSnapshot = join(
        redoDir,
        `${session.revision}${extname(session.draftPath)}`
      );
      copyFileSync(session.draftPath, redoSnapshot);
      copyFileSync(snapshot, session.draftPath);
      session.revision = previousRevision;
      session.operations = session.operations.filter(
        (item) => item.revision <= previousRevision
      );
      session.redoStack = [
        ...session.redoStack,
        {
          revision: undoneOperation.revision,
          operation: undoneOperation,
          snapshotPath: redoSnapshot,
        },
      ];
      session.updatedAt = this.now();
      this.persist(session);
      return {
        sessionId: session.id,
        revision: session.revision,
        applied: false,
        undone: true,
      };
    });
  }

  async redo(
    sessionId: string,
    expectedRevision: number
  ): Promise<OfficeEditOperationResult> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.status !== 'active') {
        throw new OfficeEditSessionError(
          session.status === 'conflict' ? 'FILE_CHANGED' : 'EDIT_FAILED',
          `编辑会话当前状态不可重做：${session.status}`,
          session.revision
        );
      }
      if (expectedRevision !== session.revision) {
        throw new OfficeEditSessionError(
          'REVISION_CONFLICT',
          `草稿版本已变化：期望 ${expectedRevision}，当前 ${session.revision}`,
          session.revision
        );
      }
      const record = session.redoStack[session.redoStack.length - 1];
      if (!record) {
        throw new OfficeEditSessionError(
          'INVALID_ARGUMENT',
          '没有可重做的草稿操作'
        );
      }
      if (!existsSync(record.snapshotPath)) {
        throw new OfficeEditSessionError(
          'DRAFT_VALIDATION_FAILED',
          '草稿重做快照缺失，无法重做'
        );
      }
      this.assertBaseUnchanged(session);
      copyFileSync(record.snapshotPath, session.draftPath);
      session.revision = record.revision;
      session.operations = [...session.operations, record.operation];
      session.redoStack = session.redoStack.slice(0, -1);
      session.updatedAt = this.now();
      this.persist(session);
      return {
        sessionId: session.id,
        revision: session.revision,
        applied: true,
        redone: true,
        ...(record.operation.changeSummary
          ? { changeSummary: record.operation.changeSummary }
          : {}),
        ...(record.operation.reference
          ? { reference: record.operation.reference }
          : {}),
      };
    });
  }

  async commit(
    sessionId: string,
    expectedRevision: number,
    options: OfficeEditCommitOptions = {}
  ): Promise<OfficeEditCommitResult> {
    const mode: 'overwrite' | 'copy' =
      options.mode === 'copy' ? 'copy' : 'overwrite';
    const saveAsCopy = mode === 'copy';
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      const canCommit =
        session.status === 'active' ||
        (saveAsCopy && session.status === 'conflict');
      if (!canCommit) {
        throw new OfficeEditSessionError(
          session.status === 'conflict' ? 'FILE_CHANGED' : 'COMMIT_FAILED',
          `编辑会话当前状态不可发布：${session.status}`,
          session.revision
        );
      }
      if (expectedRevision !== session.revision) {
        throw new OfficeEditSessionError(
          'REVISION_CONFLICT',
          `草稿版本已变化：期望 ${expectedRevision}，当前 ${session.revision}`,
          session.revision
        );
      }
      // 另存副本不改原文件，冲突/外部变更时仍允许保存草稿内容；覆盖发布必须校验原文件指纹
      if (!saveAsCopy) this.assertBaseUnchanged(session);
      if (!existsSync(session.draftPath)) {
        throw new OfficeEditSessionError(
          'DRAFT_VALIDATION_FAILED',
          '草稿文件不存在，无法发布'
        );
      }
      const draftBuffer = readFileSync(session.draftPath);
      if (session.format === 'pdf') {
        try {
          await getPdfPageCount(draftBuffer);
        } catch (err) {
          throw new OfficeEditSessionError(
            'DRAFT_VALIDATION_FAILED',
            `PDF 草稿校验失败：${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else {
        const validated = validateOoxmlBuffer(draftBuffer, {
          format: session.format,
        });
        if (!validated.valid) {
          const codes = validated.issues.map((issue) => issue.code).join(', ');
          throw new OfficeEditSessionError(
            'DRAFT_VALIDATION_FAILED',
            `草稿结构校验失败：${codes || 'unknown'}`
          );
        }
      }

      const guardian = new ExecutionGuardian();
      const outputDir = resolve(this.outputDir());
      let targetPath = session.filePath;
      if (saveAsCopy) {
        const ext = extname(session.fileName);
        const stem = session.fileName.slice(0, -ext.length) || session.fileName;
        const desired = (options.filename ?? '').trim();
        let fileName: string;
        if (desired) {
          if (
            desired.includes('/') ||
            desired.includes('\\') ||
            basename(desired) !== desired ||
            desired === '.' ||
            desired === '..'
          ) {
            throw new OfficeEditSessionError(
              'INVALID_ARGUMENT',
              '另存副本 filename 仅支持文件名，不能包含路径',
              session.revision
            );
          }
          fileName = desired.toLowerCase().endsWith(ext.toLowerCase())
            ? desired
            : `${desired}${ext}`;
        } else {
          fileName = `${stem}-副本${ext}`;
        }
        let candidate = join(outputDir, fileName);
        if (!isPathWithin(outputDir, candidate)) {
          throw new OfficeEditSessionError(
            'FILE_ACCESS_DENIED',
            '另存副本路径必须在输出目录内',
            session.revision
          );
        }
        if (existsSync(candidate)) {
          const baseName = fileName.slice(0, -ext.length);
          let counter = 2;
          while (existsSync(candidate)) {
            candidate = join(outputDir, `${baseName}-${counter}${ext}`);
            counter += 1;
          }
        }
        targetPath = candidate;
      }
      const historyRoot = resolveOfficeHistoryRoot(outputDir);
      let writeResult: Awaited<ReturnType<ExecutionGuardian['guardedWrite']>>;
      try {
        if (saveAsCopy) mkdirSync(outputDir, { recursive: true });
        writeResult = await guardian.guardedWrite(
          'edit',
          targetPath,
          async (tmpPath) => {
            mkdirSync(dirname(tmpPath), { recursive: true });
            writeFileSync(tmpPath, readFileSync(session.draftPath));
          },
          saveAsCopy
            ? undefined
            : {
                history: {
                  root: historyRoot,
                  sessionId: `edit-session:${session.id}`,
                  label: '发布编辑草稿',
                  metadata: {
                    editSessionId: session.id,
                    revision: session.revision,
                    saveMode: 'overwrite',
                  },
                },
              }
        );
      } catch (err) {
        throw new OfficeEditSessionError(
          'COMMIT_FAILED',
          `${saveAsCopy ? '另存草稿副本' : '发布草稿'}失败：${err instanceof Error ? err.message : String(err)}`,
          session.revision
        );
      }

      session.status = 'committed';
      session.updatedAt = this.now();
      this.sessions.delete(session.id);
      this.cleanupDraftFiles(session);
      return {
        sessionId: session.id,
        revision: session.revision,
        filePath: targetPath,
        mode,
        savedAsCopy: saveAsCopy,
        originalFilePath: session.filePath,
        ...(writeResult.historyEntryId
          ? { historyEntryId: writeResult.historyEntryId }
          : {}),
        beforeSha256: writeResult.beforeSha256,
        afterSha256: writeResult.afterSha256,
      };
    });
  }

  /**
   * 基于旧版 PDF 草稿当前内容重建一个可编辑的新会话：
   * 旧叠加内容保留在新会话基线草稿中（不再可单独选中），新叠加操作可继续编辑/撤销/发布。
   */
  async rebaseLegacyPdfSession(sessionId: string): Promise<OfficeEditSession> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.format !== 'pdf') {
        throw new OfficeEditSessionError(
          'UNSUPPORTED_FORMAT',
          '仅 PDF 编辑会话支持旧版叠加对象重建',
          session.revision
        );
      }
      if (session.status !== 'active') {
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          `编辑会话当前状态不可重建：${session.status}`,
          session.revision
        );
      }
      const legacyRevisions = this.legacyPdfOverlayRevisions(session);
      if (legacyRevisions.length === 0) {
        throw new OfficeEditSessionError(
          'INVALID_ARGUMENT',
          '当前会话没有旧版叠加对象，无需重建',
          session.revision
        );
      }
      this.assertBaseUnchanged(session);
      const oldDraft = readFileSync(session.draftPath);
      const source = session.filePath;
      const baseId = this.options.idFactory?.() ?? randomUUID();
      if (!SESSION_ID_RE.test(baseId)) {
        throw new OfficeEditSessionError('INVALID_ARGUMENT', '会话 id 非法');
      }
      let id = baseId;
      let suffix = 1;
      while (
        id === sessionId ||
        this.sessions.has(id) ||
        existsSync(this.sessionDir(id))
      ) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      const draftDir = this.sessionDir(id);
      const draftPath = join(draftDir, basename(source));
      const draftRelativePath = relative(this.outputDir(), draftPath).replace(
        /\\/g,
        '/'
      );
      const now = this.now();
      let baseFingerprint: FileFingerprint;
      try {
        baseFingerprint = captureFileFingerprint(source);
        mkdirSync(draftDir, { recursive: true });
        writeFileSync(draftPath, oldDraft);
      } catch (err) {
        rmSync(draftDir, { recursive: true, force: true });
        throw new OfficeEditSessionError(
          'EDIT_FAILED',
          `重建编辑草稿失败：${err instanceof Error ? err.message : String(err)}`,
          session.revision
        );
      }
      const next: OfficeEditSession = {
        id,
        filePath: source,
        fileName: basename(source),
        format: 'pdf',
        baseFingerprint,
        draftPath,
        draftRelativePath,
        revision: 0,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        operations: [],
        redoStack: [],
      };
      this.sessions.set(id, next);
      this.persist(next);
      session.status = 'discarded';
      session.updatedAt = now;
      this.sessions.delete(session.id);
      this.cleanupDraftFiles(session);
      return cloneSession(next);
    });
  }

  async discard(sessionId: string): Promise<void> {
    return this.withLock(sessionId, async () => {
      const session = this.requireSession(sessionId);
      session.status = 'discarded';
      session.updatedAt = this.now();
      this.sessions.delete(session.id);
      this.cleanupDraftFiles(session);
    });
  }

  /** 由撤销/重做/关闭等调用的访问检查：返回活动会话列表（不含草稿内容） */
  listSessions(): OfficeEditSession[] {
    return Array.from(this.sessions.values()).map(cloneSession);
  }

  async cleanupExpired(): Promise<number> {
    const cutoff = this.now() - this.ttlMs;
    const ids: string[] = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.status !== 'active' || session.updatedAt < cutoff) {
        ids.push(id);
      }
    }
    let removed = 0;
    for (const id of ids) {
      const session = this.sessions.get(id);
      if (!session) continue;
      await this.withLock(id, async () => {
        const current = this.sessions.get(id);
        if (!current) return;
        this.sessions.delete(id);
        this.cleanupDraftFiles(current);
        removed += 1;
      });
    }
    // 清理磁盘上未被本实例加载的过期会话目录
    const root = this.draftRootDir();
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || this.sessions.has(entry.name)) continue;
        const loaded = this.loadFromDisk(entry.name);
        if (!loaded) continue;
        if (loaded.status === 'active' && loaded.updatedAt >= cutoff) continue;
        this.cleanupDraftFiles(loaded);
        removed += 1;
      }
    }
    return removed;
  }
}
