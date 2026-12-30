// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * RequirementTracker — 需求追踪（D3/M5，StageOrchestrator §4.7 需求追踪 ID）
 *
 * requirementId 从 ImplicitEngineHook 命中 goal/requirement 上下文时生成，
 * 存储于项目目录 requirements.json（与 rules.md / artifacts.json 同层）。
 * 覆盖检查：每项需求 → 证据（artifacts.json 中 requirementId 标签匹配，
 * 或 title/content 含需求 8 字符片段——证据映射，非状态判断，与 CS02 不冲突）。
 *
 * 说明：四阶段产物（PRD→设计→实现→测试）依赖 StageOrchestrator 阶段链（未建），
 * 本模块先落地"需求 ID 生成 + 需求→产物证据映射"基础，阶段链就绪后直接消费。
 */

import { join } from 'path';
// 2026-12-01（packages 独立化 P2）：条目存储经**推送注入端口**（实现在 app 组合根）。
import { getProjectWorkspacePorts } from './projectWorkspacePorts';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { createHash } from 'crypto';
import {
  isSafePathSegment,
  resolveDataSubDir,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('project:requirementTracker');

export type RequirementType =
  | 'goal'
  | 'requirement'
  | 'scope'
  | 'constraint'
  | 'knowledge';

export interface Requirement {
  id: string;
  type: RequirementType;
  content: string;
  createdAt: string;
  sessionId?: string;
}

export interface RequirementCoverage {
  requirement: Requirement;
  /** 是否有证据（实现/测试产物） */
  covered: boolean;
  /** 证据 artifact 标题列表 */
  evidence: string[];
}

const REQUIREMENTS_FILE = 'requirements.json';

const VALID_REQUIREMENT_TYPES: readonly RequirementType[] = [
  'goal',
  'requirement',
  'scope',
  'constraint',
  'knowledge',
];

function isRequirementEntry(value: unknown): value is Requirement {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.content === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.type === 'string' &&
    (VALID_REQUIREMENT_TYPES as readonly string[]).includes(record.type) &&
    (record.sessionId === undefined || typeof record.sessionId === 'string')
  );
}

/** 确定性 ID：内容 sha1 前 12 位 → 稳定跨重启 + 内容去重友好 */
function requirementIdOf(content: string): string {
  return `req_${createHash('sha1').update(content).digest('hex').slice(0, 12)}`;
}

/** 证据匹配：需求内容片段（8 字符窗口）出现在 artifact 文本中 */
function hasEvidenceFragment(
  reqContent: string,
  artifactText: string
): boolean {
  const content = reqContent.trim();
  if (!content) return false;
  if (artifactText.includes(content)) return true;
  for (let i = 0; i <= content.length - 8; i++) {
    if (artifactText.includes(content.slice(i, i + 8))) return true;
  }
  return false;
}

export class RequirementTracker {
  constructor(
    private projectId: string,
    private projectsRoot?: string
  ) {
    // P0（issue #2596）：projectId 直接参与 `join(base, projectId)` ⇒ 必须是单一安全路径段
    if (!isSafePathSegment(projectId)) {
      throw new AppError(
        `projectId 非法（必须是单一安全路径段）：${projectId}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PROJECT_REQUIREMENT_INVALID_PROJECT_ID'
      );
    }
  }

  private get dir(): string {
    const base = this.projectsRoot || resolveDataSubDir('projects');
    return join(base, this.projectId);
  }

  private get filePath(): string {
    return join(this.dir, REQUIREMENTS_FILE);
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  private load(): Requirement[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      if (!Array.isArray(parsed)) {
        throw new Error('requirements.json 内容不是数组');
      }
      const valid = parsed.filter(isRequirementEntry);
      if (valid.length !== parsed.length) {
        logger.warn('需求文件包含结构非法条目，已跳过', {
          path: this.filePath,
          invalid: parsed.length - valid.length,
        });
      }
      return valid;
    } catch (e) {
      // 损坏文件先备份原始字节，避免下一次 save 直接覆盖丢失
      const backupPath = `${this.filePath}.corrupt-${Date.now()}.bak`;
      try {
        renameSync(this.filePath, backupPath);
        logger.warn('需求文件损坏，已备份原文件', {
          path: this.filePath,
          backupPath,
          error: String(e),
        });
      } catch (backupErr) {
        logger.error('需求文件损坏且备份失败', {
          path: this.filePath,
          error: String(e),
          backupError: String(backupErr),
        });
        void handleError(e, {
          module: 'project:requirementTracker',
          action: 'load',
        });
        // 备份失败时阻止后续 register/save 覆盖损坏原文件
        throw e;
      }
      void handleError(e, {
        module: 'project:requirementTracker',
        action: 'load',
      });
      return [];
    }
  }

  private save(reqs: Requirement[]): void {
    this.ensureDir();
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(reqs, null, 2), 'utf-8');
    renameSync(tmpPath, this.filePath);
  }

  /**
   * 注册需求（D3/M5）：内容去重——同内容复用同一 requirementId
   * @throws 内容为空时抛错（调用方已过滤，正常不会触发）
   */
  register(input: {
    type: RequirementType;
    content: string;
    sessionId?: string;
  }): Requirement {
    const content = input.content.trim();
    if (!content) {
      throw new Error('Requirement content is empty');
    }
    if (!(VALID_REQUIREMENT_TYPES as readonly string[]).includes(input.type)) {
      throw new Error(`Invalid requirement type: ${String(input.type)}`);
    }
    const id = requirementIdOf(content);
    const existing = this.load();
    const found = existing.find((r) => r.id === id);
    if (found) return found;
    const req: Requirement = {
      id,
      type: input.type,
      content,
      createdAt: new Date().toISOString(),
      sessionId: input.sessionId,
    };
    existing.push(req);
    this.save(existing);
    logger.info('需求已注册', {
      projectId: this.projectId,
      requirementId: id,
      type: input.type,
      contentPreview: content.slice(0, 60),
    });
    return req;
  }

  /** 列出全部已注册需求 */
  list(): Requirement[] {
    return this.load();
  }

  /**
   * 内容是否已注册（BUG-9：供计数判断"本次是否新增"，避免去重命中仍自增）
   */
  isRegistered(content: string): boolean {
    const trimmed = content.trim();
    if (!trimmed) return false;
    const id = requirementIdOf(trimmed);
    return this.load().some((r) => r.id === id);
  }

  /**
   * 覆盖检查（D3/M5）：每项需求 → 证据映射
   * 证据 = artifacts.json 中 requirementId 标签匹配，或 title/content 含需求片段
   */
  async checkCoverage(): Promise<RequirementCoverage[]> {
    const reqs = this.load();
    const artifacts = await this.loadArtifacts();
    return reqs.map((req) => {
      const evidence = artifacts
        .filter(
          (a) =>
            a.requirementId === req.id ||
            hasEvidenceFragment(req.content, `${a.title} ${a.content}`)
        )
        .map((a) => a.title);
      return {
        requirement: req,
        covered: evidence.length > 0,
        evidence,
      };
    });
  }

  private async loadArtifacts(): Promise<
    Array<{
      title: string;
      content: string;
      requirementId?: string;
    }>
  > {
    const artifacts: Array<{
      title: string;
      content: string;
      requirementId?: string;
    }> = [];
    const seen = new Set<string>();
    const addArtifact = (a: {
      id?: string;
      title: string;
      content: string;
      requirementId?: string;
    }): void => {
      const key = a.id || `${a.title}\0${a.content}`;
      if (seen.has(key)) return;
      seen.add(key);
      artifacts.push({
        title: a.title,
        content: a.content,
        requirementId: a.requirementId,
      });
    };

    // 旧格式 artifacts.json（已迁移项目仍可能保存 input 型构件）
    const p = join(this.dir, 'artifacts.json');
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf-8'));
        if (Array.isArray(parsed)) {
          for (const a of parsed as Array<{
            id?: string;
            title?: string;
            content?: string;
            requirementId?: string;
          }>) {
            if (!a || typeof a !== 'object') continue;
            addArtifact({
              id: typeof a.id === 'string' ? a.id : undefined,
              title: typeof a.title === 'string' ? a.title : '',
              content: typeof a.content === 'string' ? a.content : '',
              requirementId:
                typeof a.requirementId === 'string'
                  ? a.requirementId
                  : undefined,
            });
          }
        }
      } catch {
        /* artifacts.json 损坏时仍继续合并 items.db */
      }
    }

    // G-1 修复：S2 迁移后 artifacts.json 被改名 .bak → 原实现只读该文件，
    // 覆盖检查全部返回 covered=false（迁移后需求证据永远为空）。
    // E-1 修复：双存储并存时不能二选一，合并 items.db（kind='artifact'）来源。
    try {
      const store = getProjectWorkspacePorts().createProjectItemStore(
        this.projectId
      );
      try {
        await store.initialize();
        const items = await store.list('artifact');
        for (const i of items) {
          addArtifact({
            id: i.id,
            title: i.title,
            content: i.content,
            requirementId: i.requirementId,
          });
        }
      } finally {
        await store.close().catch(() => {});
      }
    } catch {
      /* items.db 不可用时保留 artifacts.json 已读取的证据 */
    }

    return artifacts;
  }
}

/** 便捷工厂 */
export function createRequirementTracker(
  projectId: string,
  projectsRoot?: string
): RequirementTracker {
  return new RequirementTracker(projectId, projectsRoot);
}
