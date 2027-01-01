/**
 * 项目文件列表/上传 handler（P2 切片 8 / issue #1388 自 project-artifact-handlers.ts 抽出）
 */
import type http from 'http';
import { join } from 'path';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { json, readBody } from './handler-utils';
import { isProjectSandboxInScope } from './projectSandboxScope';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

const logger = getLogger('project:artifactHandlers');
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
    const PROJECT_FILE_WALK_MAX_DEPTH = 4;
    const PROJECT_FILE_WALK_MAX_FILES = 500;
    const walk = (dir: string, rel: string, depth: number): void => {
      if (
        depth > PROJECT_FILE_WALK_MAX_DEPTH ||
        files.length >= PROJECT_FILE_WALK_MAX_FILES
      )
        return;
      let entries: import('fs').Dirent[] = [];
      try {
        entries = _readdir(dir, { withFileTypes: true });
      } catch {
        /* @ignore-catch — 子目录不可读时跳过该目录（ENOENT/权限等） */
        return;
      }
      for (const e of entries) {
        if (files.length >= PROJECT_FILE_WALK_MAX_FILES) return;
        const full = join(dir, e.name);
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (rel === '' && !e.name.startsWith('.')) {
            dirs.push({ name: e.name, type: 'dir' });
          }
          if (!e.name.startsWith('_')) walk(full, relPath, depth + 1);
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
    const body = await readBody(req);
    const { filename, data } = JSON.parse(body) as {
      filename?: string;
      data?: string;
    };
    if (!filename || !data) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '缺少 filename 或 data 参数' });
      return;
    }

    // 安全：拒绝含路径穿越的文件名
    if (
      filename.includes('..') ||
      filename.includes('/') ||
      filename.includes('\\')
    ) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '文件名不允许包含路径' });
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

    // 方案二收尾：上传的输入材料默认落入 00_input/（目录约定），自动创建
    const inputDir = join(project.sandboxPath, '00_input');
    if (!existsSync(inputDir)) {
      mkdirSync(inputDir, { recursive: true });
    }

    const destPath = join(inputDir, filename);
    const buffer = Buffer.from(data, 'base64');
    writeFileSync(destPath, buffer);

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
