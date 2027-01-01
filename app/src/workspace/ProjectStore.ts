/**
 * 项目文件存储
 *
 * 将项目持久化到 .liri/projects/ 目录下，每个项目一个 JSON 文件。
 * 支持项目级规则继承（.liri/projects/<id>/rules.md）。
 */

// C1（2026-10-09）：项目 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
  rmSync,
  renameSync,
} from 'fs';
import { isAbsolute, join, resolve } from 'path';
import type {
  Project,
  ProjectBoard,
  ProjectBoardColumn,
  ProjectPdcaSnapshot,
  WorkItemTemplate,
  WorkItem,
  WorkItemStatus,
} from './types';
import { WorkItemStore } from './WorkItemStore';
import {
  isPathWithin,
  isSafePathSegment,
  resolveDataDir,
  resolveScopedWorkspaceRoot,
} from '@openliri/infra/environment';
// P2（2026-11-03）：项目工作区根的唯一解析入口（env > 用户设置 > 默认）
import { resolveProjectWorkspaceRoot } from './projectWorkspaceRoot';
import {
  canonicalizeWorkspacePath,
  relocateProject,
  workspacePathKey,
  writeProjectContextFile,
  type RelocateProjectResult,
} from './projectStoreRelocation';
export type { RelocateProjectResult } from './projectStoreRelocation';
// 多租户 P3：项目归属（创建请求的身份；本地身份不写字段、也不做过滤）
import {
  canAccessOwnerKey,
  currentOwnerKey,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
// 2026-11-03（缺口 #2）：新建项目通知进程内订阅者（AlwaysOn 运行期注册）
import { globalEventBus } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { CacheService } from '@openliri/infra/cache/CacheService';
import {
  cloneWorkItemTemplate,
  findBuiltinTemplate,
  listBuiltinTemplates,
  statusLabelFor,
} from './projectStoreDefaults';

const logger = getLogger('workspace:ProjectStore');

/** 项目存储子目录 */
const PROJECTS_DIR = 'projects';

/**
 * 项目文件存储
 * 每个项目存储为 .liri/projects/<id>.json
 */
export class ProjectStore {
  /** 存储目录 */
  private storeDir: string;

  /** #2832：按文件 mtime+size 缓存已解析项目，列表热读不再逐个 readFileSync/JSON.parse */
  private fileCache = new CacheService<
    { mtimeMs: number; size: number; project: Project }
  >({
    enableAutoCleanup: false,
    defaultTTL: 24 * 60 * 60 * 1000,
  });

  /** 工作项存储（用于构建看板） */
  private workItemStore: WorkItemStore;

  constructor(liriDir: string, workItemStore: WorkItemStore) {
    this.storeDir = join(liriDir, PROJECTS_DIR);
    this.workItemStore = workItemStore;
  }

  /**
   * 确保存储目录存在
   */
  private ensureDir(): void {
    if (!existsSync(this.storeDir)) {
      mkdirSync(this.storeDir, { recursive: true });
      return;
    }
    // issue #2550：存在但非目录（被文件占用）必须显式报错，不得静默当空项目
    if (!statSync(this.storeDir).isDirectory()) {
      throw new Error(`项目存储路径不是目录: ${this.storeDir}`);
    }
  }

  /**
   * 读取项目（兼容旧路径，惰性迁移到新路径）
   */
  private _readProject(id: string): Project | null {
    // issue #1889：id 直接参与路径拼接，非法路径段一律按不存在处理
    if (!isSafePathSegment(id)) return null;
    const newPath = join(this.storeDir, id, 'project.json');
    if (existsSync(newPath)) {
      try {
        const parsed = JSON.parse(readFileSync(newPath, 'utf-8')) as unknown;
        // issue #2551：新路径同样校验 project.id 与目录名一致
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as { id?: unknown }).id === id
        ) {
          return parsed as Project;
        }
        logger.warn('跳过 id 与目录名不一致的新格式项目文件', { dir: id });
      } catch {
        logger.warn('新格式项目文件 JSON 损坏，尝试旧格式回退', { dir: id });
      }
    }

    // 惰性迁移：旧路径存在则迁移到新路径
    const legacyPath = join(this.storeDir, `${id}.json`);
    if (existsSync(legacyPath)) {
      try {
        const parsed = JSON.parse(readFileSync(legacyPath, 'utf-8')) as unknown;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          (parsed as { id?: unknown }).id !== id
        ) {
          logger.warn('跳过 id 与文件名不一致的旧格式项目文件', {
            file: `${id}.json`,
          });
          return null;
        }
        const project = parsed as Project;
        // 补足可能缺失的 phase 字段
        if (!project.phase) {
          project.phase =
            project.status === 'completed'
              ? 'completed'
              : project.status === 'archived'
                ? 'archived'
                : 'active';
        }
        this.save(project); // 写入新路径
        // 不删除旧文件以保安全，后续版本清理
        return project;
      } catch {
        // @ignore-catch 旧路径 JSON 损坏时按"不存在"处理，不阻断主流程
        return null;
      }
    }

    return null;
  }

  /**
   * 列出项目。
   *
   * @param workspaceId 可选。传入 ⇒ 只列该 workspace 的项目（旧链路兼容）；
   *   缺省 ⇒ 列出全部可访问项目（项目首页目录契约，2026-12-05）。
   *   `workspaceId` 是历史字段（项目在会话内创建时可能为 `session_*`），
   *   不应作为项目目录的可见性边界。
   */
  list(workspaceId?: string): Project[] {
    this.ensureDir();

    {
      const entries = readdirSync(this.storeDir, { withFileTypes: true });
      const projects: Project[] = [];
      const seen = new Set<string>();
      const existingNewDirs = new Set<string>();
      const inWorkspace = (project: Project): boolean =>
        !workspaceId || project.workspaceId === workspaceId;

      // 新路径：子目录中的 project.json（issue #2551：校验 id 与目录名一致且合法）
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const projectPath = join(this.storeDir, entry.name, 'project.json');
        if (!existsSync(projectPath)) continue;
        if (!isSafePathSegment(entry.name)) {
          logger.warn('跳过非法目录名的项目目录', { dir: entry.name });
          continue;
        }
        try {
          const stat = statSync(projectPath);
          const cached = this.fileCache.get(projectPath);
          let project: Project;
          if (
            cached &&
            cached.mtimeMs === stat.mtimeMs &&
            cached.size === stat.size
          ) {
            project = cached.project;
          } else {
            const content = readFileSync(projectPath, 'utf-8');
            const parsed = JSON.parse(content) as unknown;
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              (parsed as { id?: unknown }).id !== entry.name
            ) {
              logger.warn('跳过 id 与目录名不一致的新格式项目文件', {
                dir: entry.name,
              });
              continue;
            }
            project = parsed as Project;
            this.fileCache.set(projectPath, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              project,
            });
          }
          existingNewDirs.add(entry.name);
          // 多租户 P3：已认证身份看不到他人项目（本地身份 `canAccessOwnerKey` 恒真）
          if (
            inWorkspace(project) &&
            canAccessOwnerKey(project.ownerKey) &&
            !seen.has(project.id)
          ) {
            projects.push({
              ...project,
              ...(project.sessionIds
                ? { sessionIds: [...project.sessionIds] }
                : {}),
            });
            seen.add(project.id);
          }
        } catch {
          // @ignore-catch 单个项目 JSON 损坏时跳过，不阻断列表
        }
      }

      // 旧路径：<id>.json 文件（惰性迁移）
      for (const entry of entries) {
        if (!(entry.isFile() && entry.name.endsWith('.json'))) continue;
        {
          const legacyPath = join(this.storeDir, entry.name);
          const id = entry.name.replace(/\.json$/, '');
          if (!isSafePathSegment(id)) continue;
          // 新路径已有合法项目（或已迁移）不允许旧文件覆盖
          if (existingNewDirs.has(id) || seen.has(id)) continue;

          try {
            const content = readFileSync(legacyPath, 'utf-8');
            const parsed = JSON.parse(content) as unknown;
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              (parsed as { id?: unknown }).id !== id
            ) {
              logger.warn('跳过 id 与文件名不一致的旧格式项目文件', {
                file: entry.name,
              });
              continue;
            }
            const project = parsed as Project;
            if (inWorkspace(project) && canAccessOwnerKey(project.ownerKey)) {
              // 补足缺失字段并迁移
              if (!project.phase) {
                project.phase =
                  project.status === 'completed'
                    ? 'completed'
                    : project.status === 'archived'
                      ? 'archived'
                      : 'active';
              }
              this.save(project); // 写入新路径
              projects.push(project);
              seen.add(project.id);
            }
          } catch {
            // @ignore-catch 旧路径项目 JSON 损坏时跳过，不阻断列表与迁移
          }
        }
      }

      // #2832：清理本轮扫描不存在的缓存项（外部删除/迁移后不残留）。
      for (const cachedPath of this.fileCache.keys()) {
        if (!existsSync(cachedPath)) this.fileCache.delete(cachedPath);
      }

      // Phase 0.C：置顶优先；同为置顶按 sortOrder 升序；其余按最近更新倒序。
      projects.sort((a, b) => {
        const pinnedDiff =
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        if (pinnedDiff !== 0) return pinnedDiff;
        if (a.pinned && b.pinned) {
          const aOrder = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
          const bOrder = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
          if (aOrder !== bOrder) return aOrder - bOrder;
        } else if (
          a.sortOrder !== undefined &&
          b.sortOrder !== undefined &&
          a.sortOrder !== b.sortOrder
        ) {
          return a.sortOrder - b.sortOrder;
        }
        return (
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
        );
      });

      return projects;
    }
  }

  /**
   * 获取单个项目
   *
   * 多租户 P3：越权读与"不存在"返回同一结果（`null`），不泄露项目存在性。
   */
  get(id: string): Project | null {
    const project = this._readProject(id);
    return project && canAccessOwnerKey(project.ownerKey) ? project : null;
  }

  /**
   * 保存项目（写入新目录结构 <id>/project.json）
   */
  save(project: Project): void {
    if (!isSafePathSegment(project.id)) {
      throw new Error(
        `非法项目 id（必须是单个安全路径段）: ${JSON.stringify(project.id)}`
      );
    }
    this.ensureDir();
    const dirPath = join(this.storeDir, project.id);
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true });
    }
    const filePath = join(this.storeDir, project.id, 'project.json');
    // D-5 修复：原子写（临时文件 + rename）。原实现直接 writeFileSync，
    // 写一半崩溃 → project.json 损坏 → _readProject 返回 null → 项目静默"消失"。
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(project, null, 2), 'utf-8');
    renameSync(tmpPath, filePath);
    // P0-1/P0-2: 幂等补写项目上下文文件，覆盖 create/update/惰性迁移所有写路径
    writeProjectContextFile(this.storeDir, project);
  }

  /**
   * 创建项目
   */
  create(params: {
    workspaceId: string;
    name: string;
    description?: string;
    template?: Project['template'];
    tags?: string[];
    sandboxPath?: string;
    /** E-7: 显式指定项目 ID（migrateWorktrees 保留旧 worktreeId，避免会话/历史无法关联） */
    id?: string;
    /** P0-5: 延迟创建 sandbox 文件夹（自动建项目时设为 true，等首次使用再 mkdir） */
    delaySandbox?: boolean;
  }): Project {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectStore.create');
    try {
      this.ensureDir();

      if (params.id !== undefined && !isSafePathSegment(params.id)) {
        throw new Error(
          `非法项目 id（必须是单个安全路径段）: ${JSON.stringify(params.id)}`
        );
      }
      const now = new Date().toISOString();
      const id = params.id ?? `proj_${Date.now()}_${randomIdSuffix(6)}`;

      // 解析 sandboxPath：用户指定 > 默认路径（`<项目工作区根>/<projectId>`）
      // 本地身份默认根由 `resolveProjectWorkspaceRoot()` 提供
      //（`LIRI_PROJECTS_DIR` > 设置 `projectsDirectory` > `~/Documents/LiriProjects`）；
      // 已认证身份必须落到 `resolveScopedWorkspaceRoot()`，不能落到进程级 Documents。
      const local = isLocalPrincipal();
      const defaultRoot = local
        ? resolveProjectWorkspaceRoot()
        : resolveScopedWorkspaceRoot();
      const sandboxPath = params.sandboxPath ?? join(defaultRoot, id);

      // P0（2026-11-03，cwd 方案 §六.3）：sandboxPath **写入期校验** —— 元数据一旦
      // 指向不可用路径，工具链要到 spawn 期才炸（libuv 把 chdir 失败误报成 cmd.exe 缺失）。
      // 显式指定时：必须绝对路径；已存在则必须是目录（存在为文件 ⇒ 拒绝写入）。
      // `delaySandbox`（自动建项目/迁移）允许目录尚不存在（延迟创建契约），但同样要绝对。
      if (!isAbsolute(sandboxPath)) {
        throw new Error(
          `项目 sandboxPath 必须是绝对路径，收到: ${JSON.stringify(sandboxPath)}`
        );
      }
      if (!local && !isPathWithin(defaultRoot, sandboxPath)) {
        throw new Error(
          `项目 sandboxPath 必须位于当前身份的工作区根内: ${defaultRoot}`
        );
      }
      if (existsSync(sandboxPath) && !statSync(sandboxPath).isDirectory()) {
        throw new Error(
          `项目 sandboxPath 已存在但不是目录: ${sandboxPath}（请换一个路径或先移走该文件）`
        );
      }
      // #2357：显式 id 已存在时不得静默覆盖；同规范路径幂等返回，不同路径明确冲突
      const existingById = this.get(id);
      if (existingById) {
        if (
          existingById.sandboxPath &&
          resolve(existingById.sandboxPath) === resolve(sandboxPath)
        ) {
          return existingById;
        }
        throw new Error(
          `项目 id "${id}" 已存在且绑定其他路径: ${existingById.sandboxPath}`
        );
      }
      if (!params.delaySandbox && !existsSync(sandboxPath)) {
        mkdirSync(sandboxPath, { recursive: true });
      }

      // Phase 0.A：规范路径 + 唯一性（同一目录/符号链接/大小写变体不产生重复工作区）
      const canonicalSandboxPath = canonicalizeWorkspacePath(sandboxPath);
      const canonicalKey = workspacePathKey(canonicalSandboxPath);
      const existing = this.list().find(
        (p) => p.sandboxPath && workspacePathKey(p.sandboxPath) === canonicalKey
      );
      if (existing) {
        logger.info('工作区目录已存在，复用既有项目', {
          projectId: existing.id,
          requestedName: params.name,
          sandboxPath: canonicalSandboxPath,
        });
        span?.setAttribute('projectId', existing.id);
        span?.setStatus({ code: SpanStatusCode.OK });
        return existing;
      }

      const project: Project = {
        id,
        workspaceId: params.workspaceId,
        name: params.name,
        description: params.description || '',
        status: 'active',
        phase: 'active',
        workItemIds: [],
        sessionIds: [],
        pdcaIds: [],
        template: params.template,
        tags: params.tags || [],
        sandboxPath: canonicalSandboxPath,
        // 多租户 P3：归属取创建请求的身份（本地身份 ⇒ undefined ⇒ 字段不落盘，零变更）
        ownerKey: currentOwnerKey(),
        createdAt: now,
        updatedAt: now,
      };

      this.save(project); // 项目上下文文件由 save() 幂等补写（P0-1/P0-2）

      logger.info('项目已创建', { projectId: id, name: params.name });
      // 2026-11-03（缺口 #2）：新建项目必须通知进程内订阅者 —— 此前 AlwaysOn 只在启动时
      // `collectProjects()` 收集一次 ⇒ 新建项目要重启才进入自主执行（与删除侧的
      // `project:deleted` 对称）。`delaySandbox`（自动建项目/迁移）时目录可能尚不存在，
      // 订阅方按 `pathExists` 自行跳过（不在此处替它判）。
      globalEventBus.publish('project:created', {
        projectId: project.id,
        name: project.name,
        path: canonicalSandboxPath,
        ownerKey: project.ownerKey,
      });
      span?.setAttribute('projectId', id);
      span?.setStatus({ code: SpanStatusCode.OK });
      return project;
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      void handleError(e, {
        module: 'workspace:ProjectStore',
        action: 'create',
      });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  relocate(id: string, nextSandboxPath: string): RelocateProjectResult | null {
    const result = relocateProject(this, id, nextSandboxPath);
    return result;
  }

  /**
   * #2832：批量持久化项目手动排序（一次调用/一次广播；按 expectedUpdatedAt 做乐观并发校验）。
   */
  reorderProjects(
    entries: Array<{
      id: string;
      sortOrder: number;
      expectedUpdatedAt?: string;
    }>
  ): {
    updated: Project[];
    missing: string[];
    conflicts: Array<{ id: string; currentUpdatedAt: string }>;
  } {
    const byId = new Map(this.list().map((project) => [project.id, project]));
    const updated: Project[] = [];
    const missing: string[] = [];
    const conflicts: Array<{ id: string; currentUpdatedAt: string }> = [];
    const now = new Date().toISOString();
    for (const entry of entries) {
      const project = byId.get(entry.id);
      if (!project) {
        missing.push(entry.id);
        continue;
      }
      if (
        entry.expectedUpdatedAt !== undefined &&
        project.updatedAt !== entry.expectedUpdatedAt
      ) {
        conflicts.push({
          id: entry.id,
          currentUpdatedAt: project.updatedAt,
        });
        continue;
      }
      if (project.sortOrder === entry.sortOrder) {
        updated.push(project);
        continue;
      }
      const next: Project = {
        ...project,
        sortOrder: entry.sortOrder,
        updatedAt: now,
      };
      this.save(next);
      updated.push(next);
    }
    return { updated, missing, conflicts };
  }

  /**
   * 更新项目字段
   */
  update(
    id: string,
    updates: Partial<
      Pick<
        Project,
        | 'name'
        | 'description'
        | 'status'
        | 'tags'
        | 'template'
        | 'pinned'
        | 'sortOrder'
      >
    >
  ): Project | null {
    const project = this.get(id);
    if (!project) return null;

    const merged: Project = {
      ...project,
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    if (updates.status === 'completed' || updates.status === 'archived') {
      merged.completedAt = new Date().toISOString();
    } else if (updates.status === 'active' || updates.status === 'paused') {
      // 离开完成态（active/paused）必须清掉完成时间，避免非完成项目仍带 completedAt
      delete merged.completedAt;
    }

    this.save(merged);
    return merged;
  }

  /**
   * Phase 0.D：读取工作区有序会话账本（返回副本；项目不存在 ⇒ 空数组）。
   */
  listSessionIds(id: string): string[] {
    const project = this.get(id);
    return project?.sessionIds ? [...project.sessionIds] : [];
  }

  /**
   * 将会话挂入工作区账本（前插；已存在则幂等不重排）。
   * 对齐 DSH `Workspace.attachSession`：会话归属由账本显式记录。
   */
  attachSession(id: string, sessionId: string): Project | null {
    const project = this.get(id);
    if (!project) return null;
    const ids = project.sessionIds ? [...project.sessionIds] : [];
    if (ids.includes(sessionId)) return project;
    const merged: Project = {
      ...project,
      sessionIds: [sessionId, ...ids],
      updatedAt: new Date().toISOString(),
    };
    this.save(merged);
    return merged;
  }

  /**
   * 用会话归属对账项目 `sessionIds` 账本（DSH Workspace.sessionIds 对齐，2027-01-01）。
   *
   * 历史项目的账本可能为空（会话只有 metadata.projectId / workspaceId）——
   * 以调用方派生的 `projectId → 会话 id 列表` 为准：保留账本既有相对顺序、
   * 追加缺失项、移除不再属于该项目的旧项；只有真正变化时才写盘。
   */
  reconcileSessionIds(
    desiredByProject: ReadonlyMap<string, readonly string[]>
  ): { updatedProjects: number; attached: number; detached: number } {
    let updatedProjects = 0;
    let attached = 0;
    let detached = 0;
    for (const project of this.list()) {
      const desired = [...new Set(desiredByProject.get(project.id) ?? [])];
      const desiredSet = new Set(desired);
      const current = project.sessionIds ?? [];
      const kept = current.filter((sid) => desiredSet.has(sid));
      const keptSet = new Set(kept);
      const missing = desired.filter((sid) => !keptSet.has(sid));
      const next = [...kept, ...missing];
      const changed =
        next.length !== current.length ||
        next.some((sid, index) => sid !== current[index]);
      if (!changed) continue;
      const removedCount = current.filter((sid) => !desiredSet.has(sid)).length;
      attached += missing.length;
      detached += removedCount;
      this.save({ ...project, sessionIds: next });
      updatedProjects++;
    }
    return { updatedProjects, attached, detached };
  }

  /**
   * 将会话从工作区账本移除（幂等；项目不存在返回 null）。
   */
  detachSession(id: string, sessionId: string): Project | null {
    const project = this.get(id);
    if (!project) return null;
    const ids = project.sessionIds ?? [];
    if (!ids.includes(sessionId)) return project;
    const merged: Project = {
      ...project,
      sessionIds: ids.filter((sid) => sid !== sessionId),
      updatedAt: new Date().toISOString(),
    };
    this.save(merged);
    return merged;
  }

  /**
   * 在账本内移动会话（DOM insertBefore 语义）：
   * - `beforeSessionId` 省略 ⇒ 追加到末尾；
   * - 会话或锚点不在账本中 ⇒ 原样返回（不写盘）；
   * - 位置未变化 ⇒ 原样返回（不写盘）。
   */
  insertSessionBefore(
    id: string,
    sessionId: string,
    beforeSessionId?: string
  ): Project | null {
    const project = this.get(id);
    if (!project) return null;
    const ids = project.sessionIds ? [...project.sessionIds] : [];
    if (!ids.includes(sessionId)) return project;
    const next = ids.filter((sid) => sid !== sessionId);
    if (beforeSessionId !== undefined) {
      const anchor = next.indexOf(beforeSessionId);
      if (anchor < 0) return project;
      next.splice(anchor, 0, sessionId);
    } else {
      next.push(sessionId);
    }
    if (next.every((sid, index) => sid === ids[index])) return project;
    const merged: Project = {
      ...project,
      sessionIds: next,
      updatedAt: new Date().toISOString(),
    };
    this.save(merged);
    return merged;
  }

  /**
   * #2835：项目目录健康诊断——同 sandboxPath 重复组 + 失效目录项目清单。
   */
  diagnoseProjectDirectories(): {
    total: number;
    duplicateGroups: Array<{
      sandboxPath: string;
      keeperId: string;
      duplicateIds: string[];
      projects: Array<{
        id: string;
        name: string;
        sandboxPath: string;
        sessionCount: number;
        updatedAt?: string;
      }>;
    }>;
    missing: Array<{
      id: string;
      name: string;
      sandboxPath: string;
      sessionCount: number;
    }>;
  } {
    const projects = this.list();
    const byPath = new Map<string, Project[]>();
    const missing: Array<{
      id: string;
      name: string;
      sandboxPath: string;
      sessionCount: number;
    }> = [];
    for (const project of projects) {
      const raw = project.sandboxPath?.trim();
      if (!raw) continue;
      const key = workspacePathKey(raw);
      const group = byPath.get(key) ?? [];
      group.push(project);
      byPath.set(key, group);
      if (!existsSync(raw)) {
        missing.push({
          id: project.id,
          name: project.name,
          sandboxPath: raw,
          sessionCount: project.sessionIds?.length ?? 0,
        });
      }
    }
    const duplicateGroups: Array<{
      sandboxPath: string;
      keeperId: string;
      duplicateIds: string[];
      projects: Array<{
        id: string;
        name: string;
        sandboxPath: string;
        sessionCount: number;
        updatedAt?: string;
      }>;
    }> = [];
    for (const group of byPath.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort(
        (a, b) =>
          (b.sessionIds?.length ?? 0) - (a.sessionIds?.length ?? 0) ||
          (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
          a.id.localeCompare(b.id)
      );
      const keeper = sorted[0];
      duplicateGroups.push({
        sandboxPath: keeper.sandboxPath ?? '',
        keeperId: keeper.id,
        duplicateIds: sorted.slice(1).map((p) => p.id),
        projects: sorted.map((p) => ({
          id: p.id,
          name: p.name,
          sandboxPath: p.sandboxPath ?? '',
          sessionCount: p.sessionIds?.length ?? 0,
          updatedAt: p.updatedAt,
        })),
      });
    }
    return { total: projects.length, duplicateGroups, missing };
  }

  /**
   * #2835：清理同路径重复项目（合并账本到保留项并移除重复注册）与失效目录项目注册。
   * 不删除用户 sandbox 目录/文件；会话迁移/解绑由调用方处理。
   */
  cleanupProjectDirectories(options?: { removeMissing?: boolean }): {
    merged: Array<{
      winnerId: string;
      loserId: string;
      sessionIds: string[];
    }>;
    deletedMissingIds: string[];
    deletedIds: string[];
  } {
    const diagnosis = this.diagnoseProjectDirectories();
    const merged: Array<{
      winnerId: string;
      loserId: string;
      sessionIds: string[];
    }> = [];
    const deletedIds: string[] = [];
    const removeMissing = options?.removeMissing !== false;
    for (const group of diagnosis.duplicateGroups) {
      const keeper = this.get(group.keeperId);
      if (!keeper) continue;
      let keeperChanged = false;
      const sessionIds = [...(keeper.sessionIds ?? [])];
      const pdcaIds = [...(keeper.pdcaIds ?? [])];
      const workItemIds = [...(keeper.workItemIds ?? [])];
      for (const loserId of group.duplicateIds) {
        const loser = this.get(loserId);
        if (!loser) continue;
        for (const sid of loser.sessionIds ?? []) {
          if (!sessionIds.includes(sid)) {
            sessionIds.push(sid);
            keeperChanged = true;
          }
        }
        for (const pid of loser.pdcaIds ?? []) {
          if (!pdcaIds.includes(pid)) {
            pdcaIds.push(pid);
            keeperChanged = true;
          }
        }
        for (const wid of loser.workItemIds ?? []) {
          if (!workItemIds.includes(wid)) {
            workItemIds.push(wid);
            keeperChanged = true;
          }
        }
        if (this.delete(loserId)) {
          deletedIds.push(loserId);
          merged.push({
            winnerId: keeper.id,
            loserId,
            sessionIds: [...(loser.sessionIds ?? [])],
          });
        }
      }
      if (keeperChanged) {
        this.save({
          ...keeper,
          sessionIds,
          pdcaIds,
          workItemIds,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    const deletedMissingIds: string[] = [];
    if (removeMissing) {
      for (const item of diagnosis.missing) {
        if (this.delete(item.id)) {
          deletedMissingIds.push(item.id);
          deletedIds.push(item.id);
        }
      }
    }
    return { merged, deletedMissingIds, deletedIds };
  }

  /**
   * 移除工作区注册（Phase 0.B，2026-12-26）。
   *
   * 只删除 `<data>/projects/<id>` 注册/业务元数据；**不删除**用户 sandbox 目录、
   * sandbox 内文件、项目历史（`data/history/<id>`）、会话记录与日志——对齐 DSH
   * `WorkspaceRegistry.delete` 的「移除注册，保留数据」语义。物理删除文件另设
   * 显式高危入口，不在本方法内隐式执行。
   */
  delete(id: string): boolean {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectStore.delete');
    span?.setAttribute('projectId', id);
    try {
      if (!isSafePathSegment(id)) return false;
      // 多租户 P3：先校验归属再删 —— 越权与"删除失败"同一结果（false），
      // 且**不会**动他人的项目目录 / 历史记录。
      const existing = this._readProject(id);
      if (existing && !canAccessOwnerKey(existing.ownerKey)) {
        logger.warn('拒绝删除他人项目', { projectId: id });
        span?.setStatus({ code: SpanStatusCode.OK });
        return false;
      }

      const dirPath = join(this.storeDir, id);
      let deleted = false;

      try {
        if (existsSync(dirPath)) {
          rmSync(dirPath, { recursive: true, force: true });
          deleted = true;
          logger.info('项目已删除', { projectId: id });
        }
      } catch (e) {
        // @ignore-catch 项目目录删除失败仅记录（项目实体仍删除），不阻断删除主流程
        void handleError(e, {
          module: 'workspace:ProjectStore',
          action: 'deleteDirectory',
        });
      }

      // BUG-4 修复：兼容旧格式（仅 <id>.json 未迁移的项目）。
      // 原实现只删目录，legacy-only 项目返回 false → 404 且文件残留 → 项目永远删不掉。
      try {
        const legacyPath = join(this.storeDir, `${id}.json`);
        if (existsSync(legacyPath)) {
          unlinkSync(legacyPath);
          deleted = true;
          logger.info('旧格式项目文件已删除', { projectId: id });
        }
      } catch (e) {
        // @ignore-catch legacy 文件删除失败仅记录，不阻断删除主流程
        void handleError(e, {
          module: 'workspace:ProjectStore',
          action: 'deleteLegacyFile',
        });
      }

      // Phase 0.B：项目历史（data/history/<id>）、sandbox 文件与会话日志均保留。
      // 仅移除注册记录，供后续“移除工作区/归档工作区”语义使用。

      span?.setStatus({ code: SpanStatusCode.OK });
      return deleted;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  /**
   * 将工作项关联到项目
   */
  addWorkItem(projectId: string, workItemId: string): Project | null {
    const project = this.get(projectId);
    if (!project) return null;

    if (!project.workItemIds.includes(workItemId)) {
      project.workItemIds.push(workItemId);
      project.updatedAt = new Date().toISOString();
      this.save(project);
    }

    return project;
  }

  /**
   * 从项目移除工作项关联
   */
  removeWorkItem(projectId: string, workItemId: string): Project | null {
    const project = this.get(projectId);
    if (!project) return null;
    if (!project.workItemIds.includes(workItemId)) return project;

    project.workItemIds = project.workItemIds.filter((id) => id !== workItemId);
    project.updatedAt = new Date().toISOString();
    this.save(project);
    return project;
  }

  /**
   * 将 PDCA 任务关联到项目
   */
  addPdca(projectId: string, pdcaId: string): Project | null {
    const project = this.get(projectId);
    if (!project) return null;

    if (!project.pdcaIds.includes(pdcaId)) {
      project.pdcaIds.push(pdcaId);
      project.updatedAt = new Date().toISOString();
      this.save(project);
    }
    return project;
  }

  /**
   * P1-4（2026-12-05）：写入最近一次编排阶段快照。
   *
   * 同步读改写（与 `addPdca` 同口径）；`lastFailedAt` 在未显式传入时保留旧值，
   * 避免阶段推进把最近失败时间冲掉。
   */
  setPdcaSnapshot(
    projectId: string,
    snapshot: Partial<Omit<ProjectPdcaSnapshot, 'updatedAt'>>
  ): Project | null {
    const project = this.get(projectId);
    if (!project) return null;

    const next = {
      ...(project.pdcaSnapshot ?? {}),
      ...Object.fromEntries(
        Object.entries(snapshot).filter(([, value]) => value !== undefined)
      ),
      updatedAt: new Date().toISOString(),
    } as ProjectPdcaSnapshot;

    const merged: Project = {
      ...project,
      pdcaSnapshot: next,
      updatedAt: next.updatedAt,
    };
    this.save(merged);
    return merged;
  }

  /**
   * 列出项目下所有 PDCA 任务 ID
   */
  listPdcaIds(projectId: string): string[] {
    const project = this.get(projectId);
    if (!project) return [];
    return [...project.pdcaIds];
  }

  /**
   * 构建项目看板
   * 按工作项状态分组，返回各列的工作项列表
   */
  buildBoard(projectId: string): ProjectBoard | null {
    const project = this.get(projectId);
    if (!project) return null;

    const allStatuses: WorkItemStatus[] = [
      'pending',
      'running',
      'paused',
      'review',
      'done',
      'failed',
    ];

    const columns: ProjectBoardColumn[] = allStatuses.map((status) => {
      const items = project.workItemIds
        .map((id) => this.workItemStore.get(id))
        .filter(
          (item): item is WorkItem => item !== null && item.status === status
        );

      return {
        id: status,
        title: statusLabelFor(status),
        items,
      };
    });

    return { projectId, columns };
  }

  /**
   * 获取项目级规则内容
   */
  getRules(projectId: string): string {
    if (!isSafePathSegment(projectId)) return '';
    const rulesPath = join(this.storeDir, projectId, 'rules.md');
    if (!existsSync(rulesPath)) return '';

    try {
      return readFileSync(rulesPath, 'utf-8');
    } catch {
      // @ignore-catch 规则文件读取失败返回空串，调用方按"无规则"处理
      return '';
    }
  }

  /**
   * 保存项目级规则
   */
  saveRules(projectId: string, content: string): void {
    if (!isSafePathSegment(projectId)) {
      throw new Error(
        `非法项目 id（必须是单个安全路径段）: ${JSON.stringify(projectId)}`
      );
    }
    const rulesPath = join(this.storeDir, projectId, 'rules.md');
    const rulesDir = join(this.storeDir, projectId);

    if (!existsSync(rulesDir)) {
      mkdirSync(rulesDir, { recursive: true });
    }

    writeFileSync(rulesPath, content, 'utf-8');
  }

  /**
   * 获取工作项模板列表
   */
  getTemplates(): WorkItemTemplate[] {
    const templates = listBuiltinTemplates();
    return templates.map((template) => cloneWorkItemTemplate(template));
  }

  /**
   * 获取指定类型的工作项模板
   */
  getTemplate(type: WorkItemTemplate['type']): WorkItemTemplate | undefined {
    const template = findBuiltinTemplate(type);
    return template ? cloneWorkItemTemplate(template) : undefined;
  }

  /**
   * 按模板创建工作项
   */
  createWorkItemFromTemplate(
    projectId: string,
    params: {
      title: string;
      description?: string;
      type?: WorkItemTemplate['type'];
    }
  ): WorkItem | null {
    const project = this.get(projectId);
    if (!project) return null;

    const template = this.getTemplate(params.type || 'task');
    const item = this.workItemStore.create({
      workspaceId: project.workspaceId,
      title: params.title,
      description: params.description || template?.description || '',
      type: template?.type || 'task',
      tags: template?.defaultTags,
      priority: template?.defaultPriority,
    });

    if (item) {
      this.addWorkItem(projectId, item.id);
    }

    return item;
  }
}

/**
 * 从 .liri/ 目录创建 ProjectStore 实例
 */
export function createProjectStore(
  liriDir: string,
  workItemStore: WorkItemStore
): ProjectStore {
  // P1-1: 防御日志 — systemPromptSections 固定读 resolveDataDir()/projects/<id>/project-context.md，
  // 若用非默认数据目录创建 store，context 会写错位置导致 AI 读不到，此处提前暴露
  try {
    if (liriDir !== resolveDataDir()) {
      logger.warn(
        'createProjectStore: liriDir 与 resolveDataDir() 不一致，project-context.md 将写到读取端不可见的位置',
        { liriDir, dataDir: resolveDataDir() }
      );
    }
  } catch {
    /* 防御日志失败不影响创建 */
  }
  return new ProjectStore(liriDir, workItemStore);
}
