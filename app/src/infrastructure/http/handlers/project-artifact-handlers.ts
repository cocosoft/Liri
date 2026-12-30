/**
 * 项目构件 HTTP API 处理器
 *
 * GET    /v1/projects/:projectId/artifacts?kind=input|output  列出构件
 * POST   /v1/projects/:projectId/artifacts                    添加/更新构件
 * DELETE /v1/projects/:projectId/artifacts/:artifactId        删除构件
 */

import type http from 'http';
import { join } from 'path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import { randomUUID } from 'crypto';
import {
  isPathWithin,
  isSafePathSegment as isSafeProjectId,
  resolveDataDir,
  resolveScopedWorkspaceRoot,
} from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';
import { getSessionOwner } from '@openliri/service/execution';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
// C1（D-117）：构件存储 / 上下文服务 / 引擎钩子 的导入已移除（改经服务层端口，见下方 C1 注释块）
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { readBody, json } from './handler-utils';
// C1（2026-09-30 D-111，零散单点收尾）：改经服务层端口（本批仅**动态**取用面）
// C1（2026-09-30 D-116，`workspace` 域 P4）：项目条目存储 / 类型位改经服务层端口
// C1（2026-09-30 D-117，`project` 域静态面）：构件存储 / 上下文服务 / 引擎钩子 / 类型位改经端口
// （原相对/具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { ProjectContextDto } from '@openliri/service/runtime/api/workspaceOpsPorts';
import type {
  ArtifactKindDto,
  ProjectArtifactDto,
} from '@openliri/service/runtime/api/projectOpsPorts';

const logger = getLogger('project:artifactHandlers');

/** C1（D-116）：项目条目存储（workspace 域）经端口取用（原逐处**直接构造**实例） */
async function getItemStore(projectId: string) {
  return (await getCoreAPI().getWorkspaceOpsPort()).getProjectItemStore(
    projectId
  );
}

/**
 * BUG-10 修复：projectId 路径穿越防护。
 * projectId 直接参与 `join(projectsDir, projectId)`，含路径分隔符/`..` 可穿越目录。
 * 2026-12-30（issue #1896）：统一复用 infra `isSafePathSegment`。
 */

/** 上传文件名校验：拒绝路径分隔、冒号、控制字符、. / .. 与 Windows 末尾点/空格 */
function isSafeUploadFilename(filename: string): boolean {
  if (!filename || filename === '.' || filename === '..') return false;
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes(':')
  ) {
    return false;
  }
  if (/[\x00-\x1f]/.test(filename)) return false;
  if (filename.endsWith('.') || filename.endsWith(' ')) return false;
  return true;
}

/** 删除文件路径校验：允许正斜杠相对子路径，拒绝绝对路径/穿越段/冒号/控制字符等 */
function isSafeDeleteFilename(filename: string): boolean {
  if (!filename) return false;
  if (filename.startsWith('/') || filename.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(filename)) return false;
  if (filename.includes('\\') || filename.includes(':')) return false;
  if (/[\x00-\x1f]/.test(filename)) return false;
  if (filename.endsWith('.') || filename.endsWith(' ')) return false;
  const segments = filename.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return false;
  return true;
}

const PROJECT_CONTEXT_TYPES = [
  'goal',
  'scope',
  'constraint',
  'requirement',
  'knowledge',
] as const;

/** 严格 base64 解码：非法字符/长度/padding 位置返回 null（调用方转 400） */
function decodeBase64Strict(data: string): Buffer | null {
  if (data === '') return Buffer.alloc(0);
  const compact = data.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  return Buffer.from(compact, 'base64');
}

/** 解析 JSON 对象请求体；非法 JSON / 非对象 / 数组返回 null（调用方转 400） */
function parseJsonObjectBody(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 序列化时归一化换行，保证规则/域名始终为单行 */
function normalizeSingleLine(text: string): string {
  return text.replace(/\r\n?|\n/g, ' ').trim();
}

/** P0-3: 存储路径收敛到 resolveDataDir()/projects/（每次动态解析，支持 override） */
function getProjectsDir(): string {
  return join(resolveDataDir(), 'projects');
}

/**
 * 2026-12-30（issue #2326）：项目文件面的纵深校验。
 * 历史项目可能已经带着越界 `sandboxPath` 落盘，不能只靠创建期拦截。
 */
function isProjectSandboxInScope(sandboxPath: string): boolean {
  const principal = getRequestPrincipal();
  if (isLocalPrincipal(principal)) return true;
  return isPathWithin(resolveScopedWorkspaceRoot(principal), sandboxPath);
}

/** C1（D-117）：构件存储（`project` 域；原**模块级单例**）经端口取用 */
async function getArtifactStore() {
  return (await getCoreAPI().getProjectOpsPort()).getProjectArtifactStore(
    getProjectsDir()
  );
}

/**
 * F-19（2026-10-28）：读端点必须先确认项目存在。
 *
 * `ProjectItemStore.initialize()` 会 `mkdirSync(<data>/projects/<id>)` 并建库
 * —— 于是「读」也会给**不存在的项目**留下一个只有 `items.db` 的空目录。
 * 真机复现：一次拼错 id 的深链访问就让后端落下空目录（且该目录不进 `/v1/projects`，
 * 属静默副作用）。故 context / summaries / artifacts 三个读端点先查 ProjectStore；
 * 不存在直接 404，**不触碰** item store。
 */
async function projectExists(projectId: string): Promise<boolean> {
  const store = await (
    await getCoreAPI().getWorkspaceOpsPort()
  ).getProjectStore();
  return !!store.get(projectId);
}

/** 项目不存在时的统一拒绝（不产生任何磁盘副作用） */
function rejectUnknownProject(res: http.ServerResponse): void {
  json(res, 404, { error: '项目不存在' });
}

/** GET /v1/projects/:projectId/artifacts */
export async function handleListArtifacts(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  if (!isSafeProjectId(projectId)) {
    json(res, 400, { error: '非法 projectId' });
    return;
  }
  const url = new URL(
    req.url || '/',
    `http://${req.headers.host || LOCAL_SERVICE_HOST}`
  );
  const kind = url.searchParams.get('kind') as ArtifactKindDto | null;
  const effectiveKind =
    kind === 'input' || kind === 'output' ? kind : undefined;

  // F-19：不存在的项目直接 404（否则下方 items.db 回退会给它建空目录）
  if (!(await projectExists(projectId))) {
    rejectUnknownProject(res);
    return;
  }

  // E-1 修复：合并两处来源（artifacts.json 旧格式 + items.db 已迁移成果）。
  // 原实现"优先 artifacts.json、仅当空才回退 items.db"——双写时某一侧数据被隐藏，
  // 且"保存→迁移→保存"无限循环。items.db 通过 type=artifact_input 区分 input，
  // input/output/全部查询都需合并并按 effectiveKind 过滤。
  const artifactStore = await getArtifactStore();
  const jsonArtifacts = artifactStore.list(projectId, effectiveKind);
  const dbArtifacts = await listArtifactsFromItemsDb(projectId);
  const merged = [...jsonArtifacts];
  const seen = new Set(merged.map((a) => a.id));
  for (const a of dbArtifacts) {
    if (effectiveKind && a.kind !== effectiveKind) continue;
    if (!seen.has(a.id)) {
      merged.push(a);
      seen.add(a.id);
    }
  }
  json(res, 200, merged);
}

/**
 * P0-1 修复：从 items.db（S2 迁移目标存储）回退读取构件。
 * S2 迁移把旧格式 artifacts.json 迁入 project_items kind='artifact'，
 * type='artifact_input' 保留 input 分类，其余映射为 output。
 */
async function listArtifactsFromItemsDb(
  projectId: string
): Promise<ProjectArtifactDto[]> {
  try {
    const items = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).listProjectItemArtifacts(projectId);
    return items.map((item) => ({
      id: item.id,
      projectId: item.projectId,
      kind:
        item.type === 'artifact_input'
          ? ('input' as const)
          : ('output' as const),
      sessionId: item.sessionId,
      refId: item.messageId,
      ...(item.requirementId ? { requirementId: item.requirementId } : {}),
      title: item.title,
      content: item.content,
      createdAt: item.createdAt,
    }));
  } catch (e) {
    logger.warn('回退读取 items.db 成果失败', {
      projectId,
      error: String(e),
    });
    return [];
  }
}

/** POST /v1/projects/:projectId/artifacts */
export async function handleSaveArtifact(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // G-3/F-19：不存在的项目不得触碰存储/创建幽灵目录
    if (!(await projectExists(projectId))) {
      rejectUnknownProject(res);
      return;
    }
    const body = await readBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }

    if (
      typeof data.title !== 'string' ||
      !data.title ||
      typeof data.content !== 'string' ||
      !data.content
    ) {
      json(res, 400, { error: '缺少 title 或 content' });
      return;
    }

    // BUG-10 修复：kind 白名单（原实现任意字符串可写入）
    const kind =
      data.kind === undefined || data.kind === '' ? 'output' : data.kind;
    if (kind !== 'input' && kind !== 'output') {
      json(res, 400, { error: 'kind 必须是 input 或 output' });
      return;
    }
    for (const key of [
      'id',
      'sessionId',
      'refId',
      'requirementId',
      'createdAt',
    ] as const) {
      const value = data[key];
      if (value !== undefined && typeof value !== 'string') {
        json(res, 400, { error: `${key} 必须是字符串` });
        return;
      }
    }

    const artifact: ProjectArtifactDto = {
      id: typeof data.id === 'string' && data.id ? data.id : randomUUID(),
      projectId,
      kind,
      title: data.title,
      content: data.content,
      sessionId:
        typeof data.sessionId === 'string' ? data.sessionId : undefined,
      refId: typeof data.refId === 'string' ? data.refId : undefined,
      ...(typeof data.requirementId === 'string' && data.requirementId
        ? { requirementId: data.requirementId }
        : {}),
      createdAt:
        typeof data.createdAt === 'string' && data.createdAt
          ? data.createdAt
          : new Date().toISOString(),
    };

    // P34（2026-11-02）：按会话反查持有者 ⇒ 构件绑定到工作项 / 派工。
    // 无 running 派工（普通对话）⇒ 两者皆缺省，写入行为与改造前一致。
    if (artifact.sessionId) {
      const owner = await getSessionOwner(artifact.sessionId);
      if (owner.ticketId) artifact.workItemId = owner.ticketId;
      if (owner.assignmentId) artifact.assignmentId = owner.assignmentId;
    }

    // E-1 修复：按迁移状态分流写入，避免 artifacts.json ↔ items.db 双写分裂。
    // input 型 items.db 不承载（kind 仅 context/artifact），始终写 artifacts.json；
    // output 型已迁移（rules.md 不存在 → items.db 为当前存储）写 items.db，
    // 与 ImplicitEngineHook 的 migrated 判断一致。
    const migrated = !existsSync(join(getProjectsDir(), projectId, 'rules.md'));
    if (kind === 'output' && migrated) {
      const itemStore = await getItemStore(projectId);
      try {
        await itemStore.initialize();
        await itemStore.upsert({
          id: artifact.id,
          projectId,
          kind: 'artifact',
          type: 'artifact',
          title: artifact.title,
          content: artifact.content,
          sessionId: artifact.sessionId,
          messageId: artifact.refId,
          ...(artifact.requirementId
            ? { requirementId: artifact.requirementId }
            : {}),
          ...(artifact.workItemId ? { workItemId: artifact.workItemId } : {}),
          ...(artifact.assignmentId
            ? { assignmentId: artifact.assignmentId }
            : {}),
          createdAt: artifact.createdAt,
          updatedAt: new Date().toISOString(),
        });
      } finally {
        await itemStore.close().catch(() => {});
      }
    } else {
      const artifactStore = await getArtifactStore();
      artifactStore.save(artifact);
    }
    logger.info('构件已保存', { projectId, artifactId: artifact.id });
    json(res, 200, artifact);
  } catch (e) {
    logger.error('保存构件失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'saveArtifact',
    });
    json(res, 500, { error: '保存构件失败' });
  }
}

/** DELETE /v1/projects/:projectId/artifacts/:artifactId */
export async function handleDeleteArtifact(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  artifactId: string
): Promise<void> {
  if (!isSafeProjectId(projectId)) {
    json(res, 400, { error: '非法 projectId' });
    return;
  }
  // 未知项目直接 404，避免 getItemStore.initialize() 创建幽灵目录/items.db
  if (!(await projectExists(projectId))) {
    rejectUnknownProject(res);
    return;
  }
  // E-1 修复：同时删 artifacts.json 与 items.db（原实现只删 json，
  // 已迁移成果（items.db）删不掉 → 列表删了又"冒出"）。
  const artifactStore = await getArtifactStore();
  const jsonDeleted = artifactStore.delete(projectId, artifactId);
  let dbDeleted = false;
  const itemStore = await getItemStore(projectId);
  try {
    await itemStore.initialize();
    const existingArtifacts = await itemStore.list('artifact');
    if (existingArtifacts.some((item) => item.id === artifactId)) {
      await itemStore.delete(artifactId);
      dbDeleted = true;
    }
  } catch {
    // @ignore-catch itemStore 初始化/读取失败不影响 artifacts.json 删除结果
  } finally {
    await itemStore.close().catch(() => {});
  }
  json(
    res,
    jsonDeleted || dbDeleted ? 200 : 404,
    jsonDeleted || dbDeleted ? { ok: true } : { error: '构件不存在' }
  );
}

/** GET /v1/projects/:projectId/context — 返回 rules.md 或 items.db 的 ProjectContext */
export async function handleGetProjectContext(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:getContext');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // F-19：不存在的项目直接 404（否则 items.db 回退会给它建空目录）
    if (!(await projectExists(projectId))) {
      rejectUnknownProject(res);
      return;
    }
    const rulesPath = join(getProjectsDir(), projectId, 'rules.md');
    if (existsSync(rulesPath)) {
      const entries = await (
        await getCoreAPI().getProjectOpsPort()
      ).parseProjectRulesFile(rulesPath);
      // E-9 修复：空 rules.md（迁移 rename 失败残留）不再遮蔽 items.db——
      // 原实现只要文件存在就走 rules.md，空文件也会让 items.db context 永远不可见。
      // 解析为空时继续落入 items.db 分支读取。
      if (entries.length > 0) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 200, entries);
        return;
      }
    }

    // P2-4: rules.md 已迁移到 items.db，从 SQLite 读取
    // D-1 修复：SQLite 连接必须关闭（否则句柄泄漏 + WAL 不 checkpoint + Windows 删项目 EBUSY）
    const itemStore = await getItemStore(projectId);
    try {
      if (itemStore.needsMigration()) {
        await itemStore.initialize();
        await itemStore.migrateFromLegacy();
      } else {
        await itemStore.initialize();
      }
      const items = await itemStore.list('context');
      const entries: ProjectContextDto[] = items
        .filter((item) => item.type !== 'summary')
        .map((item, idx) => ({
          type: (PROJECT_CONTEXT_TYPES as readonly string[]).includes(
            item.type ?? ''
          )
            ? (item.type as ProjectContextDto['type'])
            : 'constraint',
          content: item.content,
          ...(item.domain ? { domain: item.domain } : {}),
          line: idx + 1,
        }));
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 200, entries);
    } finally {
      await itemStore.close().catch(() => {});
    }
  } catch (e) {
    logger.error('解析项目上下文失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'getContext',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '解析项目上下文失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** GET /v1/projects/:projectId/requirements — 需求列表 + 产物证据覆盖（issue #1044） */
export async function handleGetProjectRequirements(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:getRequirements');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    if (!(await projectExists(projectId))) {
      rejectUnknownProject(res);
      return;
    }
    const coverage = await (
      await getCoreAPI().getProjectOpsPort()
    ).getProjectRequirements(projectId, getProjectsDir());
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, coverage);
  } catch (e) {
    logger.error('读取项目需求覆盖失败', {
      projectId,
      error: String(e),
    });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'getRequirements',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '读取项目需求覆盖失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** POST /v1/projects/:projectId/context — 写入 rules.md type 条目 */
export async function handleSaveProjectContext(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:saveContext');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // G-3 修复：项目存在性校验——原实现任意 projectId 都会 mkdirSync + 写
    // rules.md/items.db（幽灵目录复活），与 handleEngineHook 保持一致。
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getProjectStore();
    if (!store.get(projectId)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const body = await readBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const { type, content, domain } = data;

    if (
      typeof type !== 'string' ||
      !type ||
      !(PROJECT_CONTEXT_TYPES as readonly string[]).includes(type) ||
      typeof content !== 'string' ||
      !content
    ) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, {
        error:
          '缺少或无效的 type（需为 goal/scope/constraint/requirement/knowledge）或 content',
      });
      return;
    }
    if (domain !== undefined && typeof domain !== 'string') {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'domain 必须是字符串' });
      return;
    }
    const contentValue = normalizeSingleLine(content);
    if (!contentValue) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'content 不能为空' });
      return;
    }
    const domainValue =
      domain === undefined
        ? undefined
        : normalizeSingleLine(domain) || undefined;

    const projectDir = join(getProjectsDir(), projectId);
    if (!existsSync(projectDir)) {
      mkdirSync(projectDir, { recursive: true });
    }

    const rulesPath = join(projectDir, 'rules.md');
    // 构建设计新条目（content/domain 已归一化为单行）
    const marker = `### [${type}] ${contentValue}`;

    if (existsSync(rulesPath)) {
      const existingLines = readFileSync(rulesPath, 'utf-8').split('\n');
      // 与 migrated 分支/ImplicitEngineHook 同口径去重：已存在相同 marker 不重复写入
      if (!existingLines.some((line) => line.trim() === marker)) {
        const lines = [...existingLines];
        // 找到或创建对应 domain 的 ## 节
        if (domainValue) {
          let domainIdx = -1;
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim() === `## ${domainValue}`) {
              domainIdx = i;
              break;
            }
          }
          if (domainIdx >= 0) {
            // 在 domain 节的末尾插入（下一个 ## 或文件末尾之前）
            let insertIdx = domainIdx + 1;
            while (
              insertIdx < lines.length &&
              !lines[insertIdx].trim().startsWith('## ')
            ) {
              insertIdx++;
            }
            lines.splice(insertIdx, 0, marker);
          } else {
            // 新建 domain 节
            if (lines.length > 0 && lines[lines.length - 1] !== '') {
              lines.push('');
            }
            lines.push(`## ${domainValue}`);
            lines.push(marker);
          }
        } else {
          // 无 domain，追加到文件末尾
          if (lines.length > 0 && lines[lines.length - 1] !== '') {
            lines.push('');
          }
          lines.push(marker);
        }
        writeFileSync(rulesPath, lines.join('\n') + '\n', 'utf-8');
      }
    } else {
      // BUG-5 修复：S2 迁移后直写 rules.md 会重建文件 → needsMigration 复发 → 重复迁移。
      // 已迁移（rules.md 不存在）时写入 items.db（kind=context），保持与 ImplicitEngineHook 一致。
      // D-1 修复：SQLite 连接用毕必须关闭。
      const itemStore = await getItemStore(projectId);
      try {
        await itemStore.initialize();
        const existing = await itemStore.list('context');
        if (
          !existing.some((i) => i.type === type && i.content === contentValue)
        ) {
          await itemStore.upsert({
            id: randomUUID(),
            projectId,
            kind: 'context',
            type,
            domain: domainValue,
            title: contentValue,
            content: contentValue,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      } finally {
        await itemStore.close().catch(() => {});
      }
    }
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, { ok: true, marker });
  } catch (e) {
    logger.error('写入项目上下文失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'saveContext',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '写入项目上下文失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** POST /v1/projects/:projectId/engine-hook — 隐性引擎：分析消息并自动写入 */
export async function handleEngineHook(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:engineHook');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // G-3 修复：项目存在性校验——原实现任意 projectId 都会 mkdirSync + 写
    // items.db/requirements.json/history，已删除项目的残留会话 persist 会重建
    // 幽灵目录（数据"复活"且无法通过 UI 删除）。
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getProjectStore();
    if (!store.get(projectId)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }

    const body = await readBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    if (data.text !== undefined && typeof data.text !== 'string') {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'text 必须是字符串' });
      return;
    }
    const text = typeof data.text === 'string' ? data.text : '';

    if (!text || text.length < 5) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 200, { processed: false, reason: 'text too short' });
      return;
    }

    const result = await (
      await getCoreAPI().getProjectOpsPort()
    ).persistImplicitEngine(projectId, text, getProjectsDir());
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, {
      processed: result.contexts > 0 || result.deliverables > 0,
      ...result,
    });
  } catch (e) {
    logger.error('引擎钩子执行失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'engineHook',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '引擎钩子执行失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** GET /v1/projects/:projectId/history — 返回分组后的讨论记录 */
export async function handleGetProjectHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:getHistory');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    if (!(await projectExists(projectId))) {
      rejectUnknownProject(res);
      return;
    }
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const since = url.searchParams.get('since') || undefined;
    const limitRaw = url.searchParams.get('limit');
    let limit: number | undefined;
    if (limitRaw !== null && limitRaw !== '') {
      const parsed = Number(limitRaw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 400, { error: 'limit 必须是正整数' });
        return;
      }
      limit = Math.floor(parsed);
    }
    const groups = await (
      await getCoreAPI().getProjectOpsPort()
    ).getProjectHistory(projectId, since, limit);
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, groups);
  } catch (e) {
    logger.error('读取讨论记录失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'getHistory',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '读取讨论记录失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** GET /v1/projects/:projectId/summaries — 读取项目会话摘要/决策/小结 */
export async function handleGetSummaries(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:getSummaries');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // F-19：不存在的项目直接 404（否则下方 items.db 回退会给它建空目录）
    if (!(await projectExists(projectId))) {
      rejectUnknownProject(res);
      return;
    }
    const summariesPath = join(
      resolveDataDir(),
      'projects',
      projectId,
      'summaries.json'
    );
    if (existsSync(summariesPath)) {
      try {
        const raw = readFileSync(summariesPath, 'utf-8');
        const summaries = JSON.parse(raw);
        if (!Array.isArray(summaries)) {
          throw new Error('summaries.json 内容不是数组');
        }
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 200, summaries);
        return;
      } catch (e) {
        const backupPath = `${summariesPath}.corrupt-${Date.now()}.bak`;
        try {
          renameSync(summariesPath, backupPath);
          logger.warn('摘要文件损坏，已备份原文件', {
            path: summariesPath,
            backupPath,
            error: String(e),
          });
        } catch (backupErr) {
          logger.warn('摘要文件损坏且备份失败', {
            path: summariesPath,
            error: String(e),
            backupError: String(backupErr),
          });
        }
        void handleError(e, {
          module: 'project:artifactHandlers',
          action: 'readSummariesJson',
        });
      }
    }

    // E-2 修复：已迁移（summaries.json 缺失）回退 items.db
    // （kind='context', type='summary'，content 存 SummaryEntry 的 JSON）。
    // 原实现缺失直接返回 []——迁移后 AI 摘要永久不可见，跨会话记忆断裂。
    const itemStore = await getItemStore(projectId);
    try {
      await itemStore.initialize();
      const items = await itemStore.list('context');
      const entries = items
        .filter((i) => i.type === 'summary')
        .map((i) => {
          try {
            return JSON.parse(i.content);
          } catch {
            return null;
          }
        })
        .filter((x): x is unknown => x !== null);
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 200, entries);
      return;
    } catch {
      // @ignore-catch items.db 不可用时按空返回
    } finally {
      await itemStore.close().catch(() => {});
    }
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, []);
  } catch (e) {
    logger.error('读取摘要失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'getSummaries',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '读取摘要失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** DELETE /v1/projects/:projectId/files/:filename — 删除项目 sandbox 文件夹中的文件 */
export async function handleDeleteProjectFile(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  filename: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:deleteFile');
  span?.setAttribute('projectId', projectId);
  span?.setAttribute('filename', filename);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    // 安全校验：拒绝绝对路径/穿越段/反斜杠/冒号/控制字符；允许正斜杠相对子路径
    if (!isSafeDeleteFilename(filename)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '文件名不合法' });
      return;
    }

    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getProjectStore();
    const project = store.get(projectId);
    if (!project || !project.sandboxPath) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目或文件夹不存在' });
      return;
    }
    if (!isProjectSandboxInScope(project.sandboxPath)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }

    const { realpathSync } = await import('fs');
    const targetPath = join(project.sandboxPath, filename);
    if (!existsSync(targetPath)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '文件不存在' });
      return;
    }
    // realpath 校验：删除目标必须在项目沙箱内（防符号链接逃逸）
    const realSandbox = realpathSync(project.sandboxPath);
    const realTarget = realpathSync(targetPath);
    // #2328：复用 isPathWithin 处理根路径尾分隔符与大小写/边界归一化
    if (!isPathWithin(realSandbox, realTarget)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '文件超出项目文件夹范围' });
      return;
    }
    const { statSync, unlinkSync } = await import('fs');
    if (!statSync(targetPath).isFile()) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '仅支持删除文件，不支持删除目录' });
      return;
    }

    unlinkSync(targetPath);
    logger.info('项目文件已删除', { projectId, filename });
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, { deleted: filename });
  } catch (e) {
    logger.error('删除项目文件失败', {
      projectId,
      filename,
      error: String(e),
    });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'deleteFile',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '删除文件失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** GET /v1/projects/:projectId/files — 列出项目 sandbox 文件夹中的文件（S4 chokidar 降级） */
export async function handleListProjectFiles(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:listFiles');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getProjectStore();
    const project = store.get(projectId);
    if (!project || !project.sandboxPath) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目或文件夹不存在' });
      return;
    }
    if (!isProjectSandboxInScope(project.sandboxPath)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }
    if (!existsSync(project.sandboxPath)) {
      // F-23（2026-10-29）：读侧自愈。`delaySandbox` 的语义是「等首次使用再 mkdir」，
      // 但它只接在**写**路径（首次写文件 / 上传 00_input）⇒ 从未写过文件的项目
      // （真机 3 个：迁移建项目时旧 path 已不存在）永远没有目录，`project-context.md`
      // 的「文件夹」指向不存在的路径、提示词里的项目文件列表恒为空。
      // 首次**列目录**即补建；失败不阻断读（磁盘/权限问题不该让页面 500）。
      try {
        mkdirSync(project.sandboxPath, { recursive: true });
        logger.info('项目文件夹已按需补建', {
          projectId,
          sandboxPath: project.sandboxPath,
        });
      } catch (e) {
        // @ignore-catch best-effort：补建失败不影响读，仍按下述同形契约返回空对象
        logger.warn('项目文件夹补建失败', {
          projectId,
          sandboxPath: project.sandboxPath,
          error: String(e),
        });
      }
      span?.setStatus({ code: SpanStatusCode.OK });
      // 契约一致（2026-10-28，F-18）：缺目录时必须返回**同形对象**。
      // 原实现回 `[]`（数组）⇒ 前端 `ProjectMaterialsPanel` 的
      // `fileResult.files.length` 取到 `undefined.length` 抛 TypeError，
      // 整页落错误边界（真机实测：空项目 → 「页面发生错误」）。
      json(res, 200, { files: [], dirs: [], sandboxPath: project.sandboxPath });
      return;
    }
    const { readdirSync: _readdir, statSync: _stat } = await import('fs');
    // 方案二收尾：递归列出沙箱文件，files 的 name/path 为相对路径（含子目录），
    // 配合 00_input/01_work/output/ 目录约定；跳过隐藏/临时目录（_ 前缀）
    // E-8 修复：递归加深度（≤4）与文件数（≤500）上限，避免含 node_modules/.git
    // 时全量遍历慢、响应膨胀。
    const files: Array<{
      name: string;
      size: number;
      type: string;
      path: string;
    }> = [];
    const dirs: Array<{ name: string; type: 'dir' }> = [];
    const PROJECT_ARTIFACT_MAX_DEPTH = 4;
    const PROJECT_ARTIFACT_MAX_FILES = 500;
    const walk = (dir: string, rel: string, depth: number): void => {
      if (
        depth > PROJECT_ARTIFACT_MAX_DEPTH ||
        files.length >= PROJECT_ARTIFACT_MAX_FILES
      )
        return;
      let entries: import('fs').Dirent[] = [];
      try {
        entries = _readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (files.length >= PROJECT_ARTIFACT_MAX_FILES) return;
        const full = join(dir, e.name);
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          const hiddenOrTemp = e.name.startsWith('.') || e.name.startsWith('_');
          if (rel === '' && !hiddenOrTemp) {
            dirs.push({ name: e.name, type: 'dir' });
          }
          if (!hiddenOrTemp) walk(full, relPath, depth + 1);
        } else if (e.isFile()) {
          let size = 0;
          try {
            size = _stat(full).size;
          } catch {
            // @ignore-catch: stat 探测失败（ENOENT 等）时文件大小留 0
          }
          files.push({
            name: relPath,
            size,
            type: relPath.split('.').pop()?.toLowerCase() ?? 'other',
            path: relPath,
          });
        }
      }
    };
    walk(project.sandboxPath, '', 0);
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, { files, dirs, sandboxPath: project.sandboxPath });
  } catch (e) {
    logger.error('读取文件列表失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'listFiles',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '读取文件列表失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** #1494：项目文件上传默认上限（20MB，可用环境变量覆盖；base64 解码前预检） */
const DEFAULT_PROJECT_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

function resolveProjectUploadMaxBytes(): number {
  const raw = process.env['LIRI_PROJECT_UPLOAD_MAX_BYTES'];
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_PROJECT_UPLOAD_MAX_BYTES;
}

/** 有界读取请求体：超过上限立即停止收集（避免 base64 JSON 撑爆内存） */
function readUploadBody(
  req: http.IncomingMessage,
  maxBodyBytes: number
): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBodyBytes) {
        finish(null);
        req.resume?.();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString()));
    req.on('error', () => finish(null));
  });
}

/** POST /v1/projects/:projectId/files — 上传文件到项目 sandbox 文件夹 */
export async function handleUploadProjectFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:artifactHandlers:uploadFile');
  span?.setAttribute('projectId', projectId);
  try {
    if (!isSafeProjectId(projectId)) {
      json(res, 400, { error: '非法 projectId' });
      return;
    }
    const maxBytes = resolveProjectUploadMaxBytes();
    // JSON + base64 膨胀（4/3）+ 字段名/引号余量
    const maxBodyBytes = Math.ceil((maxBytes * 4) / 3) + 64 * 1024;
    const body = await readUploadBody(req, maxBodyBytes);
    if (body === null) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 413, {
        error: `文件超过上传大小上限（${maxBytes} bytes）`,
        maxBytes,
      });
      return;
    }
    const parsed = parseJsonObjectBody(body);
    if (!parsed) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const filename = parsed.filename;
    const data = parsed.data;
    if (typeof filename !== 'string' || !filename || typeof data !== 'string') {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '缺少 filename 或 data 参数' });
      return;
    }

    // 安全：拒绝路径分隔/冒号/控制字符/./.. 与 Windows 末尾点空格
    if (!isSafeUploadFilename(filename)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '文件名不合法' });
      return;
    }
    // 解码前按 base64 长度预检（避免超大载荷先分配 Buffer）
    const compactData = data.replace(/\s+/g, '');
    if (
      compactData.length > Math.ceil(maxBytes / 3) * 4 + 4 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(compactData) &&
      compactData.length % 4 === 0
    ) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 413, {
        error: `文件超过上传大小上限（${maxBytes} bytes）`,
        maxBytes,
      });
      return;
    }
    const buffer = decodeBase64Strict(data);
    if (!buffer) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'data 不是合法的 base64' });
      return;
    }
    if (buffer.length > maxBytes) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 413, {
        error: `文件超过上传大小上限（${maxBytes} bytes）`,
        maxBytes,
      });
      return;
    }
    const overwrite = parsed.overwrite === true;

    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getProjectStore();
    const project = store.get(projectId);
    if (!project || !project.sandboxPath) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目或文件夹不存在' });
      return;
    }
    if (!isProjectSandboxInScope(project.sandboxPath)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }

    // 方案二收尾：上传的输入材料默认落入 00_input/（目录约定），自动创建
    const inputDir = join(project.sandboxPath, '00_input');
    if (!existsSync(inputDir)) {
      mkdirSync(inputDir, { recursive: true });
    }

    const destPath = join(inputDir, filename);
    if (existsSync(destPath) && !overwrite) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 409, {
        error: `同名文件已存在：${filename}（如需覆盖请传 overwrite: true）`,
        code: 'PROJECT_FILE_EXISTS',
        filename,
      });
      return;
    }
    // 原子写：同目录临时文件 → rename，失败清理临时文件并保留原文件
    const tmpPath = join(inputDir, `.upload-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, buffer);
      renameSync(tmpPath, destPath);
    } catch (writeErr) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // @ignore-catch 临时文件清理失败不覆盖原始写错误
      }
      throw writeErr;
    }

    logger.info('文件已上传到项目', {
      projectId,
      filename,
      size: buffer.length,
    });
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, { path: destPath, filename, size: buffer.length });
  } catch (e) {
    logger.error('上传项目文件失败', { projectId, error: String(e) });
    await handleError(e, {
      module: 'project:artifactHandlers',
      action: 'uploadFile',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '上传文件失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}
