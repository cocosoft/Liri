/**
 * 项目构件存储
 *
 * 持久化路径：.liri/projects/<id>/artifacts.json
 * 存储项目资料（input）和成果（output）。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { isSafePathSegment } from '@openliri/infra/environment';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('project:ArtifactStore');

export type ArtifactKind = 'input' | 'output';

const OPTIONAL_ARTIFACT_STRING_FIELDS = [
  'sessionId',
  'refId',
  'workItemId',
  'assignmentId',
  'requirementId',
] as const;

function isValidProjectArtifact(value: unknown): value is ProjectArtifact {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.projectId !== 'string' ||
    (record.kind !== 'input' && record.kind !== 'output') ||
    typeof record.title !== 'string' ||
    typeof record.content !== 'string' ||
    typeof record.createdAt !== 'string'
  ) {
    return false;
  }
  for (const key of OPTIONAL_ARTIFACT_STRING_FIELDS) {
    if (record[key] !== undefined && typeof record[key] !== 'string') {
      return false;
    }
  }
  return true;
}

export interface ProjectArtifact {
  /** 唯一标识 */
  id: string;
  /** 所属项目 ID */
  projectId: string;
  /** 构件类型 */
  kind: ArtifactKind;
  /** 来源对话 sessionId */
  sessionId?: string;
  /** 来源消息 ID */
  refId?: string;
  /**
   * P34（2026-11-02）：产物所属**工作项**（`workitems.work_item_id`）。
   *
   * 由写入点按 `sessionId → ticket_assignments` 反查得到；缺省 ⇒ 不属于任何工作项
   * （普通对话产物，行为与改造前一致）。
   */
  workItemId?: string;
  /** P34：产出该产物的**派工**（`ticket_assignments.assignment_id`） */
  assignmentId?: string;
  /** D3/M5：关联的需求 ID */
  requirementId?: string;
  /** 标题 */
  title: string;
  /** 内容摘要 */
  content: string;
  /** 创建时间 */
  createdAt: string;
}

export class ProjectArtifactStore {
  constructor(private storeDir: string) {}

  /**
   * P0（issue #2596）：`projectId` 直接参与 `join(storeDir, projectId, …)` ⇒ 必须是**单一安全
   * 路径段**（非空、无 `..`、无分隔符、无盘符），否则可越出数据目录读写 `artifacts.json`。
   */
  private assertProjectId(projectId: string): void {
    if (!isSafePathSegment(projectId)) {
      throw new AppError(
        `projectId 非法（必须是单一安全路径段）：${projectId}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PROJECT_ARTIFACT_INVALID_PROJECT_ID'
      );
    }
  }

  private getPath(projectId: string): string {
    this.assertProjectId(projectId);
    return join(this.storeDir, projectId, 'artifacts.json');
  }

  private ensureDir(projectId: string): void {
    this.assertProjectId(projectId);
    const dir = join(this.storeDir, projectId);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private readAll(projectId: string): ProjectArtifact[] {
    const path = this.getPath(projectId);
    if (!existsSync(path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'));
      if (!Array.isArray(parsed)) {
        throw new Error('artifacts.json 内容不是数组');
      }
      const valid = parsed.filter(isValidProjectArtifact);
      if (valid.length !== parsed.length) {
        logger.warn('构件文件包含结构非法条目，已跳过', {
          path,
          invalid: parsed.length - valid.length,
        });
      }
      return valid;
    } catch (e) {
      // 损坏文件先备份原始字节，避免下一次 save 直接覆盖丢失
      const backupPath = `${path}.corrupt-${Date.now()}.bak`;
      try {
        renameSync(path, backupPath);
        logger.warn('构件文件损坏，已备份原文件', {
          path,
          backupPath,
          error: String(e),
        });
      } catch (backupErr) {
        logger.error('构件文件损坏且备份失败', {
          path,
          error: String(e),
          backupError: String(backupErr),
        });
        throw e;
      }
      void handleError(e, {
        module: 'project:ArtifactStore',
        action: 'readAll',
      });
      return [];
    }
  }

  private writeAll(projectId: string, artifacts: ProjectArtifact[]): void {
    this.ensureDir(projectId);
    const path = this.getPath(projectId);
    const tmpPath = `${path}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(artifacts, null, 2), 'utf-8');
    renameSync(tmpPath, path);
  }

  /** 列出指定类型的所有构件 */
  list(projectId: string, kind?: ArtifactKind): ProjectArtifact[] {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectArtifactStore.list');
    try {
      const all = this.readAll(projectId);
      const result = kind ? all.filter((a) => a.kind === kind) : all;
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      void handleError(e, { module: 'project:ArtifactStore', action: 'list' });
      return [];
    } finally {
      getOTelTracing().endSpanSafe(span);
    }
  }

  /** 添加/更新构件 */
  save(artifact: ProjectArtifact): void {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectArtifactStore.save');
    try {
      const all = this.readAll(artifact.projectId);
      const idx = all.findIndex((a) => a.id === artifact.id);
      if (idx >= 0) {
        all[idx] = artifact;
      } else {
        all.push(artifact);
      }
      this.writeAll(artifact.projectId, all);
      span?.setStatus({ code: SpanStatusCode.OK });
      // 方案八 8a：成果保存输出日志，便于审计与排障
      logger.info('构件已保存', {
        projectId: artifact.projectId,
        artifactId: artifact.id,
        kind: artifact.kind,
        title: artifact.title.slice(0, 60),
      });
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      void handleError(e, { module: 'project:ArtifactStore', action: 'save' });
      throw e;
    } finally {
      getOTelTracing().endSpanSafe(span);
    }
  }

  /** 删除构件 */
  delete(projectId: string, artifactId: string): boolean {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectArtifactStore.delete');
    try {
      const all = this.readAll(projectId);
      const idx = all.findIndex((a) => a.id === artifactId);
      if (idx < 0) {
        span?.setStatus({ code: SpanStatusCode.OK });
        return false;
      }
      all.splice(idx, 1);
      this.writeAll(projectId, all);
      span?.setStatus({ code: SpanStatusCode.OK });
      return true;
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      void handleError(e, {
        module: 'project:ArtifactStore',
        action: 'delete',
      });
      return false;
    } finally {
      getOTelTracing().endSpanSafe(span);
    }
  }
}
