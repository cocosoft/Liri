/**
 * 已安装文档模板存储（2026-12-20，远程模板注册表）
 *
 * 存放位置：`<doc-templates 根>/sources/<name>.hbs` + `installed.json`。
 * 约束：
 * - 模板名仅允许 `[a-z0-9][a-z0-9-]{0,63}`（防路径穿越 / 文件名注入）；
 * - 文件路径一律由模板名推导，**不信任**索引里记录的 path；
 * - 写入走「临时文件 + rename」原子替换；索引损坏按未安装处理（不阻塞内置模板）。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { resolveDocTemplatesDir } from '@openliri/infra/environment';
import type { TemplateMeta } from './TemplateEngine';

const logger = getLogger('doc:template');

const TEMPLATE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TEMPLATE_OUTPUT_FORMATS = new Set(['docx', 'xlsx', 'pptx', 'md']);

export interface InstalledTemplateRecord {
  meta: TemplateMeta;
  sourcePath: string;
  installedAt?: string;
  registryUrl?: string;
}

interface StoredTemplateRecord {
  meta?: unknown;
  installedAt?: unknown;
  registryUrl?: unknown;
}

export function isValidTemplateName(name: string): boolean {
  return TEMPLATE_NAME_PATTERN.test(name);
}

export function resolveDocTemplatesRoot(rootDir?: string): string {
  return rootDir && rootDir.trim()
    ? resolve(rootDir)
    : resolveDocTemplatesDir();
}

export function installedTemplatesDir(rootDir?: string): string {
  return join(resolveDocTemplatesRoot(rootDir), 'sources');
}

export function installedTemplateSourcePath(
  rootDir: string | undefined,
  name: string
): string | null {
  if (!isValidTemplateName(name)) return null;
  return join(installedTemplatesDir(rootDir), `${name}.hbs`);
}

function indexFilePath(rootDir?: string): string {
  return join(resolveDocTemplatesRoot(rootDir), 'installed.json');
}

function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // @ignore-catch — 临时文件清理失败不覆盖主错误
    }
    throw err;
  }
}

function readStoredRecords(rootDir?: string): StoredTemplateRecord[] {
  const index = indexFilePath(rootDir);
  if (!existsSync(index)) return [];
  try {
    const parsed = JSON.parse(readFileSync(index, 'utf-8')) as {
      version?: unknown;
      templates?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.templates)) {
      logger.warn('已安装模板索引格式无效，按未安装处理');
      return [];
    }
    return parsed.templates as StoredTemplateRecord[];
  } catch (err) {
    // @ignore-catch — 索引损坏不阻塞内置模板加载
    logger.warn('已安装模板索引读取失败，按未安装处理', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function sanitizeMeta(raw: unknown, sourcePath: string): TemplateMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const name = typeof m.name === 'string' ? m.name : '';
  if (!isValidTemplateName(name)) return null;
  const outputFormat =
    typeof m.outputFormat === 'string' &&
    TEMPLATE_OUTPUT_FORMATS.has(m.outputFormat)
      ? (m.outputFormat as TemplateMeta['outputFormat'])
      : 'docx';
  const tags = Array.isArray(m.tags)
    ? m.tags.filter((t): t is string => typeof t === 'string')
    : [];
  return {
    name,
    displayName:
      typeof m.displayName === 'string' && m.displayName.trim()
        ? m.displayName.trim()
        : name,
    path: sourcePath,
    outputFormat,
    description: typeof m.description === 'string' ? m.description : '',
    tags,
    version:
      typeof m.version === 'string' && m.version.trim()
        ? m.version.trim()
        : '0.0.0',
    author:
      typeof m.author === 'string' && m.author.trim()
        ? m.author.trim()
        : 'remote',
    ...(typeof m.previewImage === 'string' && m.previewImage.trim()
      ? { previewImage: m.previewImage.trim() }
      : {}),
  };
}

/**
 * 读取本地已安装的模板记录（跳过非法名 / 文件缺失 / 索引损坏项）。
 * 返回的 `meta.path` 为当前根目录下推导出的绝对路径。
 */
export function readInstalledTemplateRecords(
  rootDir?: string
): InstalledTemplateRecord[] {
  const out: InstalledTemplateRecord[] = [];
  for (const rec of readStoredRecords(rootDir)) {
    const rawMeta = rec?.meta;
    const name =
      rawMeta && typeof rawMeta === 'object'
        ? (rawMeta as { name?: unknown }).name
        : undefined;
    if (typeof name !== 'string' || !isValidTemplateName(name)) continue;
    const sourcePath = installedTemplateSourcePath(rootDir, name);
    if (!sourcePath || !existsSync(sourcePath)) continue;
    const meta = sanitizeMeta(rawMeta, sourcePath);
    if (!meta) continue;
    out.push({
      meta,
      sourcePath,
      ...(typeof rec.installedAt === 'string'
        ? { installedAt: rec.installedAt }
        : {}),
      ...(typeof rec.registryUrl === 'string'
        ? { registryUrl: rec.registryUrl }
        : {}),
    });
  }
  return out;
}

/**
 * 读取本地已安装模板源码；模板不存在/文件缺失返回 null
 */
export function readInstalledTemplateSource(
  rootDir: string | undefined,
  name: string
): string | null {
  const sourcePath = installedTemplateSourcePath(rootDir, name);
  if (!sourcePath || !existsSync(sourcePath)) return null;
  return readFileSync(sourcePath, 'utf-8');
}

/**
 * 写入/更新一个已安装模板（源码 + 索引均原子替换）。
 * 返回带绝对 `path` 的元数据，可直接注册到 TemplateEngine。
 */
export function writeInstalledTemplate(
  rootDir: string | undefined,
  meta: TemplateMeta,
  source: string,
  registryUrl?: string
): TemplateMeta {
  if (!isValidTemplateName(meta.name)) {
    throw new Error(`非法模板名：${meta.name}`);
  }
  const sourcePath = installedTemplateSourcePath(rootDir, meta.name);
  if (!sourcePath) throw new Error(`非法模板名：${meta.name}`);
  atomicWriteFile(sourcePath, source);

  const stored = readStoredRecords(rootDir).filter((rec) => {
    const rawName =
      rec?.meta && typeof rec.meta === 'object'
        ? (rec.meta as { name?: unknown }).name
        : undefined;
    return rawName !== meta.name;
  });
  const resolvedMeta: TemplateMeta = { ...meta, path: sourcePath };
  stored.push({
    meta: resolvedMeta,
    installedAt: new Date().toISOString(),
    ...(registryUrl ? { registryUrl } : {}),
  });
  atomicWriteFile(
    indexFilePath(rootDir),
    `${JSON.stringify({ version: 1, templates: stored }, null, 2)}\n`
  );
  return resolvedMeta;
}

/**
 * 卸载本地已安装模板：删除源码文件并原子重写索引。
 * 返回是否确有该模板记录（不存在时返回 false，不抛错、不写盘）。
 */
export function removeInstalledTemplate(
  rootDir: string | undefined,
  name: string
): boolean {
  if (!isValidTemplateName(name)) return false;
  const records = readStoredRecords(rootDir);
  const kept = records.filter((rec) => {
    const rawName =
      rec?.meta && typeof rec.meta === 'object'
        ? (rec.meta as { name?: unknown }).name
        : undefined;
    return rawName !== name;
  });
  if (kept.length === records.length) return false;
  const sourcePath = installedTemplateSourcePath(rootDir, name);
  if (sourcePath) rmSync(sourcePath, { force: true });
  atomicWriteFile(
    indexFilePath(rootDir),
    `${JSON.stringify({ version: 1, templates: kept }, null, 2)}\n`
  );
  return true;
}
