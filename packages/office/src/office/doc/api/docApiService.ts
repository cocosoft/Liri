/**
 * doc 域 HTTP API 的领域服务（A6-1-2c 归位）
 *
 * OfficeCLI 状态/安装、能力快照、CLI 检测、撤销、文档引用图、文档创建路由判定、
 * output 目录内文档重命名/删除/上传/下载准备等业务逻辑集中在 `@openliri/office`；
 * app 的 HTTP 外壳只保留 admin 鉴权、请求解析、状态码/错误体映射与响应写出。
 */
import * as fs from 'fs';
import * as path from 'path';

import { isPathWithin, resolveOutputDir } from '@openliri/infra/environment';
import { exportOfficeDocument } from '@openliri/infra/media/doc/officeExportService';

import { officeCliInstallService } from '../installation/OfficeCliInstallService';
import {
  buildOfficeCLIMcpConfig,
  detectOfficeCLI,
} from '../detection/OfficeCLIDetector';
import { DocumentGraph } from '../document/DocumentGraph';
import {
  listHistoryEntriesForTarget,
  resolveOfficeHistoryRoot,
} from '../execution/OfficeHistoryStore';
import type { OfficeCLIInfo } from '../types';
import { DocError } from '../DocError';

export interface DocApiDeps {
  resolveOutputDir: () => string;
  isPathWithin: (base: string, target: string) => boolean;
  getInstallService: () => {
    getStatus(): Promise<unknown>;
    install(): Promise<unknown>;
    cancel(): Promise<unknown>;
  };
  detectCli: () => Promise<OfficeCLIInfo>;
  buildMcpConfig: (info: OfficeCLIInfo) => unknown;
  loadDocumentGraph: () => Promise<{
    getRelatedDocuments(docPath: string, depth: number): unknown;
    size: number;
  }>;
}

function resolveDeps(deps?: Partial<DocApiDeps>): DocApiDeps {
  return {
    resolveOutputDir: deps?.resolveOutputDir ?? (() => resolveOutputDir()),
    isPathWithin: deps?.isPathWithin ?? isPathWithin,
    getInstallService:
      deps?.getInstallService ?? (() => officeCliInstallService),
    detectCli: deps?.detectCli ?? detectOfficeCLI,
    buildMcpConfig: deps?.buildMcpConfig ?? buildOfficeCLIMcpConfig,
    loadDocumentGraph:
      deps?.loadDocumentGraph ??
      (() =>
        DocumentGraph.load() as Promise<{
          getRelatedDocuments(docPath: string, depth: number): unknown;
          size: number;
        }>),
  };
}

/** OfficeCLI 安装状态 */
export async function getOfficeCliStatus(
  deps?: Partial<DocApiDeps>
): Promise<unknown> {
  const resolved = resolveDeps(deps);
  return resolved.getInstallService().getStatus();
}

/** 触发 OfficeCLI 异步安装，返回最新状态 */
export async function installOfficeCli(
  deps?: Partial<DocApiDeps>
): Promise<unknown> {
  const resolved = resolveDeps(deps);
  return resolved.getInstallService().install();
}

/** 取消正在进行的 OfficeCLI 安装，返回最新状态 */
export async function cancelOfficeCliInstall(
  deps?: Partial<DocApiDeps>
): Promise<unknown> {
  const resolved = resolveDeps(deps);
  return resolved.getInstallService().cancel();
}

/** 文档能力快照（formats / operations 由模块 status 决定） */
export function getDocCapabilitiesSnapshot(status: string): {
  status: string;
  formats: string[];
  operations: string[];
} {
  // OFF-20：doc_generate 在 officecli 缺失时仍可原生生成 docx/xlsx/pptx/html，
  // 因此 degraded 下创建可用（edit / render 仍依赖 officecli）
  const operations =
    status === 'full'
      ? ['create', 'read', 'edit', 'render']
      : status === 'degraded'
        ? ['create', 'read']
        : ['read'];
  return {
    status,
    formats: ['docx', 'xlsx', 'pptx', 'html'],
    operations,
  };
}

/** 手动触发 OfficeCLI 检测（先检测本地 CLI，再刷新 MCP 状态并读取能力） */
export async function detectOfficeCliState(
  ports: {
    refreshMcpStatus: () => Promise<void>;
    getCapabilities: () => {
      status: string;
      officeCliInfo: { installed: boolean };
    };
  },
  deps?: Partial<DocApiDeps>
): Promise<{
  detected: boolean;
  version?: string;
  path?: string;
  mcpConfig: unknown;
  currentStatus: string;
  connected: boolean;
}> {
  const resolved = resolveDeps(deps);
  const info = await resolved.detectCli();
  await ports.refreshMcpStatus();
  const capabilities = ports.getCapabilities();
  return {
    detected: info.installed,
    version: info.version,
    path: info.path,
    mcpConfig: info.installed ? resolved.buildMcpConfig(info) : null,
    currentStatus: capabilities.status,
    connected: capabilities.officeCliInfo.installed,
  };
}

/**
 * 撤销最近一次文档编辑（阶段 2：支持按历史版本回滚）
 *
 * `options.version`：0 = 最近一次（默认），1 = 倒数第二次……（仅多级历史范围内）。
 */
export async function undoDocEdit(
  guardian: {
    undo(target: string, options?: { version?: number }): Promise<unknown>;
  },
  target: string,
  options?: { version?: number }
): Promise<{
  target: string;
  restored: boolean;
  historyEntryId?: string;
  operation?: string;
  label?: string;
  timestamp?: number;
}> {
  const result = (await guardian.undo(target, options)) as
    | {
        historyEntryId?: string;
        operation?: string;
        label?: string;
        timestamp?: number;
      }
    | undefined;
  return {
    target,
    restored: true,
    ...(result?.historyEntryId
      ? { historyEntryId: result.historyEntryId }
      : {}),
    ...(result?.operation ? { operation: result.operation } : {}),
    ...(result?.label ? { label: result.label } : {}),
    ...(typeof result?.timestamp === 'number'
      ? { timestamp: result.timestamp }
      : {}),
  };
}

export interface DocHistoryVersionInfo {
  /** 与 undo 的 version 参数同索引：0=最近一次，1=倒数第二次…… */
  version: number;
  id: string;
  timestamp: number;
  operation: string;
  label?: string;
  fileName: string;
  beforeBytes: number;
  afterBytes: number;
  sessionId: string;
  /** 该条目有可恢复的备份文件（新建文件首次写入的条目为 false） */
  restorable: boolean;
}

/**
 * 列出目标文件的多级历史版本（阶段 2 边界补齐，2026-12-25）：
 * 结果按时间倒序，`version` 可直接传给 `undoDocEdit`。
 */
export function listDocHistory(
  target: string,
  options?: { historyRoot?: string }
): DocHistoryVersionInfo[] {
  const root = options?.historyRoot ?? resolveOfficeHistoryRoot();
  return listHistoryEntriesForTarget(root, target).map((located, index) => ({
    version: index,
    id: located.entry.id,
    timestamp: located.entry.timestamp,
    operation: located.entry.operation,
    ...(located.entry.label ? { label: located.entry.label } : {}),
    fileName: located.entry.fileName,
    beforeBytes: located.entry.beforeBytes,
    afterBytes: located.entry.afterBytes,
    sessionId: located.sessionId,
    restorable:
      located.backupAbsPath !== null && fs.existsSync(located.backupAbsPath),
  }));
}

/** 查询文档引用图 */
export async function getDocumentGraphData(
  docPath: string,
  deps?: Partial<DocApiDeps>
): Promise<{ path: string; relatedDocuments: unknown; totalNodes: number }> {
  const resolved = resolveDeps(deps);
  const graph = await resolved.loadDocumentGraph();
  return {
    path: docPath,
    relatedDocuments: graph.getRelatedDocuments(docPath, 2),
    totalNodes: graph.size,
  };
}

export type CreateDocApiResult =
  | { ok: true; type: string; template?: string; degraded?: boolean }
  | { ok: false; reason: 'invalid-type'; message: string }
  | { ok: false; reason: 'not-ready' };

/** 创建文档请求的校验与路由判定（full / degraded 均可创建：degraded 走内置原生生成） */
export async function createDocFromApi(
  body: Record<string, unknown>,
  getCapabilities: () => { status: string }
): Promise<CreateDocApiResult> {
  const validTypes = ['docx', 'xlsx', 'pptx', 'html'];
  const type = typeof body['type'] === 'string' ? body['type'] : 'docx';
  if (!validTypes.includes(type)) {
    return {
      ok: false,
      reason: 'invalid-type',
      message: `不支持的文档类型：${type}。支持：${validTypes.join(', ')}`,
    };
  }

  const capabilities = getCapabilities();
  if (capabilities.status !== 'full' && capabilities.status !== 'degraded') {
    return { ok: false, reason: 'not-ready' };
  }
  const degraded = capabilities.status === 'degraded';
  return {
    ok: true,
    type,
    template:
      typeof body['template'] === 'string' ? body['template'] : undefined,
    ...(degraded ? { degraded: true } : {}),
  };
}

/** 解析 output 目录内路径（防路径遍历；非法路径抛错） */
export async function resolveDocPathWithin(
  fileName: string,
  deps?: Partial<DocApiDeps>
): Promise<string> {
  const resolved = resolveDeps(deps);
  const base = path.resolve(resolved.resolveOutputDir());
  const target = path.resolve(path.join(base, fileName));
  if (!resolved.isPathWithin(base, target)) {
    throw new DocError('INVALID_PATH', '非法路径');
  }
  return target;
}

export type RenameDocResult =
  | { ok: true }
  | { ok: false; reason: 'missing-name'; message: string }
  | { ok: false; reason: 'not-found'; message: string }
  | { ok: false; reason: 'already-exists'; message: string };

/** 重命名 output 目录内文档 */
export async function renameDocument(
  input: { name?: string; newName?: string },
  deps?: Partial<DocApiDeps>
): Promise<RenameDocResult> {
  const name = (input.name || '').trim();
  const newName = (input.newName || '').trim();
  if (!name || !newName) {
    return {
      ok: false,
      reason: 'missing-name',
      message: 'name 与 newName 不能为空',
    };
  }
  const src = await resolveDocPathWithin(name, deps);
  const dest = await resolveDocPathWithin(newName, deps);
  if (!fs.existsSync(src)) {
    return { ok: false, reason: 'not-found', message: '文档不存在' };
  }
  // 冲突检查：目标名已存在时拒绝覆盖（避免静默覆盖导致数据丢失）；
  // Windows 大小写不敏感，仅大小写变化的重命名视为同一目标（no-op/改名大小写）。
  const sameTarget =
    process.platform === 'win32'
      ? src.toLowerCase() === dest.toLowerCase()
      : src === dest;
  if (!sameTarget && fs.existsSync(dest)) {
    return {
      ok: false,
      reason: 'already-exists',
      message: '目标文件名已存在',
    };
  }
  fs.renameSync(src, dest);
  return { ok: true };
}

export type DeleteDocResult =
  | { ok: true }
  | { ok: false; reason: 'missing-file'; message: string }
  | { ok: false; reason: 'not-found'; message: string };

/** 删除 output 目录内文档 */
export async function deleteDocumentFile(
  file: string,
  deps?: Partial<DocApiDeps>
): Promise<DeleteDocResult> {
  if (!file) {
    return { ok: false, reason: 'missing-file', message: '缺少 file 参数' };
  }
  const target = await resolveDocPathWithin(file, deps);
  if (!fs.existsSync(target)) {
    return { ok: false, reason: 'not-found', message: '文档不存在' };
  }
  fs.unlinkSync(target);
  return { ok: true };
}

/** 上传文档到 output 目录（multipart 解析留 app，本函数落盘） */
export async function uploadDocumentFile(
  input: { filename: string; content: Buffer },
  deps?: Partial<DocApiDeps>
): Promise<{ file: string }> {
  const target = await resolveDocPathWithin(input.filename, deps);
  fs.writeFileSync(target, input.content);
  return { file: input.filename };
}

type ResolveOutputFileResult =
  | { ok: true; filePath: string }
  | {
      ok: false;
      reason: 'missing-file' | 'forbidden' | 'not-found';
      message: string;
    };

function resolveExistingOutputFile(
  file: string,
  deps?: Partial<DocApiDeps>
): ResolveOutputFileResult {
  if (!file) {
    return { ok: false, reason: 'missing-file', message: '缺少 file 参数' };
  }
  const resolved = resolveDeps(deps);
  const base = path.resolve(resolved.resolveOutputDir());
  const filePath = path.join(resolved.resolveOutputDir(), file);
  const resolvedPath = path.resolve(filePath);
  if (!resolved.isPathWithin(base, resolvedPath)) {
    return { ok: false, reason: 'forbidden', message: '禁止访问' };
  }
  if (!fs.existsSync(filePath)) {
    return { ok: false, reason: 'not-found', message: '文件不存在' };
  }
  return { ok: true, filePath };
}

export type PrepareDocDownloadResult =
  | { ok: true; filePath: string; content: Buffer; contentType: string }
  | { ok: false; reason: 'missing-file'; message: string }
  | { ok: false; reason: 'forbidden'; message: string }
  | { ok: false; reason: 'not-found'; message: string };

/** 下载前校验路径/存在性并读取内容 + MIME（响应写出留 app） */
export async function prepareDocDownload(
  file: string,
  deps?: Partial<DocApiDeps>
): Promise<PrepareDocDownloadResult> {
  const resolvedFile = resolveExistingOutputFile(file, deps);
  if (!resolvedFile.ok) return resolvedFile;
  const filePath = resolvedFile.filePath;
  const content = fs.readFileSync(filePath);
  const ext = path.extname(file).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.docx':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx':
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx':
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pdf': 'application/pdf',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };
  return {
    ok: true,
    filePath,
    content,
    contentType: mimeTypes[ext] || 'application/octet-stream',
  };
}

export interface DocExportQuery {
  format?: string;
  page?: string;
  dpi?: string;
  sheet?: string;
  range?: string;
  /** PDF 导出/打印页范围（如 "1-3" / "1,4,7-9" / "all"） */
  pages?: string;
}

export type PrepareDocExportResult =
  | {
      ok: true;
      fileName: string;
      contentType: string;
      content: Buffer;
      pageCount?: number;
      missingFonts?: string[];
    }
  | {
      ok: false;
      reason: 'missing-file' | 'forbidden' | 'not-found';
      message: string;
    }
  | { ok: false; reason: 'export-failed'; code: string; message: string };

/** 导出/打印前校验路径，并调用统一 Office 导出服务生成目标格式内容（响应写出留 app） */
export async function prepareDocExport(
  file: string,
  query: DocExportQuery,
  deps?: Partial<DocApiDeps>
): Promise<PrepareDocExportResult> {
  const resolvedFile = resolveExistingOutputFile(file, deps);
  if (!resolvedFile.ok) return resolvedFile;
  const pageRaw = query.page?.trim();
  const dpiRaw = query.dpi?.trim();
  const page =
    pageRaw !== undefined && pageRaw !== '' ? Number(pageRaw) : undefined;
  const dpi =
    dpiRaw !== undefined && dpiRaw !== '' ? Number(dpiRaw) : undefined;
  try {
    const result = await exportOfficeDocument(
      resolvedFile.filePath,
      query.format?.trim() || 'pdf',
      {
        ...(page !== undefined && Number.isFinite(page) ? { page } : {}),
        ...(dpi !== undefined && Number.isFinite(dpi) ? { dpi } : {}),
        ...(query.sheet?.trim() ? { sheet: query.sheet.trim() } : {}),
        ...(query.range?.trim() ? { range: query.range.trim() } : {}),
        ...(query.pages?.trim() ? { pages: query.pages.trim() } : {}),
      }
    );
    return {
      ok: true,
      fileName: result.fileName,
      contentType: result.contentType,
      content: result.content,
      ...(result.pageCount !== undefined
        ? { pageCount: result.pageCount }
        : {}),
      ...(result.missingFonts && result.missingFonts.length > 0
        ? { missingFonts: result.missingFonts }
        : {}),
    };
  } catch (err) {
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'RENDER_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'export-failed', code, message };
  }
}
