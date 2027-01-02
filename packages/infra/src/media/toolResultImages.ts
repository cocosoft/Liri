// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 工具结果图片持久化与生命周期（T-11 Phase B2，2026-12-18）
 *
 * 背景（B1 边界）：工具结果图片引用指向受管 temp（`~/.pyapp/temp`，启动可清理），
 * 会话重放/历史查看会因 temp 被清而失效。B2 在工具结果生成时把图片复制到
 * **受管持久目录** `~/.pyapp/media/images/tool-results/<sessionId>/<batchId>/`：
 * - 位于 `MEDIA_IMAGES_ROOT` 之下 ⇒ `imagePathGuard`（既有受管媒体文件）与静态
 *   图片服务均放行，模型后续 `image_analysis(inputPath=持久路径)` 仍可读；
 * - 按会话分目录，便于生命周期清理；清理前可传入 `keepPaths`（其余会话消息仍引用
 *   的路径，如 fork 会话共享原会话图片）⇒ **不删仍被引用图片**。
 */

import { existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { isPathWithin, resolveMediaDir, resolveTempDir } from '../environment';
import { getLogger } from '../monitoring';
import { MAX_TOOL_RESULT_IMAGE_BYTES } from '../constants/mediaLimits';
import { randomIdSuffix } from '../utils/common';
import type { ToolResultImage } from '../utils/toolContract/ToolResult';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('media:toolResultImages');

const TOOL_RESULT_IMAGES_DIR = 'tool-results';
const GLOBAL_SESSION_SEGMENT = '_global';

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : GLOBAL_SESSION_SEGMENT;
}

function pathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 工具结果图片持久化根（位于 `MEDIA_IMAGES_ROOT` 之下） */
export function resolveToolResultImagesRoot(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot()
): string {
  return join(resolveMediaDir(env), 'images', TOOL_RESULT_IMAGES_DIR);
}

/** 某会话的工具结果图片目录 */
export function resolveSessionToolResultImagesDir(
  sessionId: string | undefined,
  options?: { rootDir?: string }
): string {
  const root = options?.rootDir ?? resolveToolResultImagesRoot();
  return join(root, sanitizeSegment(sessionId ?? GLOBAL_SESSION_SEGMENT));
}

/** 某会话是否已有持久化的工具结果图片目录（清理前快速跳过） */
export function sessionToolResultImagesDirExists(
  sessionId: string | undefined,
  options?: { rootDir?: string }
): boolean {
  return existsSync(resolveSessionToolResultImagesDir(sessionId, options));
}

export interface PersistToolResultImagesOptions {
  sessionId?: string;
  /** 测试注入用；缺省 `resolveToolResultImagesRoot()` */
  rootDir?: string;
  batchId?: string;
  /**
   * 2026-12-19（参考 DSH read_image）：允许把**调用方已完成读取权限校验**的
   * 任意绝对路径图片复制进工具结果媒体目录（`file_read` 读图时使用）。
   * 缺省 false：仅允许受管 temp / media images 来源（B2 原口径不变）。
   */
  allowExternalSource?: boolean;
}

export interface PersistedToolResultImages {
  /** 持久化后的图片引用（顺序与输入一致；被拒绝的非法来源不出现） */
  images: ToolResultImage[];
  /** 原路径 → 持久化路径（复制失败时为原路径，便于调用方同步改写文本引用） */
  mapping: Map<string, string>;
  copied: number;
  rejected: number;
}

function resolveImageExtension(image: ToolResultImage): string | null {
  const ext = extname(image.path).toLowerCase();
  if (MIME_BY_EXT[ext]) return ext;
  const mime = image.mimeType?.toLowerCase();
  if (mime && EXT_BY_MIME[mime]) return EXT_BY_MIME[mime] ?? null;
  return null;
}

async function validateManagedImageSource(
  path: string,
  allowExternalSource = false
): Promise<{ ok: boolean; reason?: string }> {
  if (!isAbsolute(path)) return { ok: false, reason: 'path_not_absolute' };
  const allowed =
    allowExternalSource ||
    isPathWithin(resolveTempDir(), path) ||
    isPathWithin(join(resolveMediaDir(), 'images'), path);
  if (!allowed) return { ok: false, reason: 'path_not_allowed' };
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { ok: false, reason: 'not_regular_file' };
    }
    if (info.size <= 0 || info.size > MAX_TOOL_RESULT_IMAGE_BYTES) {
      return { ok: false, reason: 'image_too_large' };
    }
    return { ok: true };
  } catch {
    // @ignore-catch — 文件缺失/不可读 ⇒ 该图拒绝持久化（调用方保持原引用或回落文本）
    return { ok: false, reason: 'file_unreadable' };
  }
}

async function copyImageToDurable(
  image: ToolResultImage,
  ext: string,
  targetDir: string,
  index: number
): Promise<string | null> {
  try {
    await mkdir(targetDir, { recursive: true });
    const destPath = join(targetDir, `image-${index + 1}${ext}`);
    await copyFile(image.path, destPath);
    return destPath;
  } catch (e) {
    // @ignore-catch — 单个复制失败保留原路径（当前仍可用），不阻断工具结果
    logger.warn('tool_result_image:persist_failed', {
      sourcePath: image.path,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/**
 * 把工具结果图片从 temp 持久化到受管媒体目录（会话 + 批次命名空间）。
 * - 已在持久化根内 ⇒ 幂等保留；
 * - 越权路径/非常规文件/超限/不可读 ⇒ 拒绝（不进入 images，不落任意文件）；
 * - 复制失败 ⇒ 保留原引用（当前可用），不阻断工具结果。
 */
export async function persistToolResultImages(
  images: readonly ToolResultImage[],
  options?: PersistToolResultImagesOptions
): Promise<PersistedToolResultImages> {
  const mapping = new Map<string, string>();
  const persisted: ToolResultImage[] = [];
  if (images.length === 0) {
    return { images: persisted, mapping, copied: 0, rejected: 0 };
  }

  const root = options?.rootDir ?? resolveToolResultImagesRoot();
  const sessionSegment = sanitizeSegment(
    options?.sessionId ?? GLOBAL_SESSION_SEGMENT
  );
  const batchId = options?.batchId ?? `batch-${randomIdSuffix(12)}`;
  const targetDir = join(root, sessionSegment, sanitizeSegment(batchId));
  let copied = 0;
  let rejected = 0;

  for (const [index, image] of images.entries()) {
    const ext = resolveImageExtension(image);
    if (!ext) {
      rejected++;
      logger.warn('tool_result_image:persist_rejected', {
        sourcePath: image.path,
        reason: 'mime_unsupported',
      });
      continue;
    }
    if (isPathWithin(root, image.path)) {
      persisted.push({
        ...image,
        mimeType: image.mimeType ?? MIME_BY_EXT[ext],
      });
      mapping.set(image.path, image.path);
      continue;
    }
    const check = await validateManagedImageSource(
      image.path,
      options?.allowExternalSource === true
    );
    if (!check.ok) {
      rejected++;
      logger.warn('tool_result_image:persist_rejected', {
        sourcePath: image.path,
        reason: check.reason,
      });
      continue;
    }
    const destPath = await copyImageToDurable(image, ext, targetDir, index);
    const finalPath = destPath ?? image.path;
    persisted.push({
      ...image,
      path: finalPath,
      mimeType: MIME_BY_EXT[ext],
    });
    mapping.set(image.path, finalPath);
    if (destPath) copied++;
  }

  if (copied > 0) {
    logger.info('tool_result_image:persisted', {
      sessionId: options?.sessionId,
      targetDir,
      copied,
      rejected,
    });
  }
  return { images: persisted, mapping, copied, rejected };
}

async function removeEmptyDirs(dir: string): Promise<void> {
  let entries: Array<{ isDirectory(): boolean; name: string }> = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // @ignore-catch — 目录已不存在/不可读 ⇒ 视为无需清理
    return;
  }
  let hasFiles = false;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await removeEmptyDirs(join(dir, entry.name));
      continue;
    }
    hasFiles = true;
  }
  if (hasFiles) return;
  try {
    await rmdir(dir);
  } catch {
    // @ignore-catch — 目录非空/已删 ⇒ 幂等忽略
  }
}

export interface CleanupToolResultImagesOptions {
  rootDir?: string;
  /** 仍被引用的图片路径（绝对路径）⇒ 不删除 */
  keepPaths?: ReadonlySet<string>;
}

/**
 * 清理某会话的持久化工具结果图片：只删该会话目录下**不在 keepPaths** 的文件。
 * 其余会话目录一律不触碰；keepPaths 为空时删除整个会话目录。
 */
export async function cleanupToolResultImagesForSession(
  sessionId: string,
  options?: CleanupToolResultImagesOptions
): Promise<{ deleted: number; kept: number }> {
  const dir = resolveSessionToolResultImagesDir(sessionId, {
    rootDir: options?.rootDir,
  });
  if (!existsSync(dir)) return { deleted: 0, kept: 0 };

  const keepKeys = new Set<string>();
  for (const p of options?.keepPaths ?? []) keepKeys.add(pathKey(p));
  let deleted = 0;
  let kept = 0;

  const walk = async (current: string): Promise<void> => {
    let entries: Array<{
      isDirectory(): boolean;
      isFile(): boolean;
      name: string;
    }>;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (e) {
      logger.warn('tool_result_image:cleanup_walk_failed', {
        dir: current,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (keepKeys.has(pathKey(full))) {
        kept++;
        continue;
      }
      try {
        await unlink(full);
        deleted++;
      } catch (e) {
        // @ignore-catch — 单文件删除失败仅告警（下次删除会话/重启再清）
        logger.warn('tool_result_image:cleanup_failed', {
          path: full,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };

  await walk(dir);
  if (kept === 0) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (e) {
      // @ignore-catch — 整目录删除失败仅告警（已删文件不可逆，目录残留无害）
      logger.warn('tool_result_image:cleanup_rmdir_failed', {
        dir,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  } else {
    await removeEmptyDirs(dir);
  }

  logger.info('tool_result_image:cleaned', { sessionId, deleted, kept });
  return { deleted, kept };
}
