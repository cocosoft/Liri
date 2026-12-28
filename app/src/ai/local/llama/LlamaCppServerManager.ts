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
 * LlamaCppServerManager — llama-server 生命周期管理（Phase 1）
 *
 * 职责：
 *  - 二进制管理：官方预编译 llama-server 下载（锁定版本）、SHA256 校验、解压
 *  - 服务生命周期：子进程拉起、/health 就绪探测、端口接管判断、崩溃退避重启、退出回收
 *  - 状态查询：供 GET /v1/llama/status 与专业配置页面（Phase 3）使用
 *
 * 配置来源优先级：configProvider（config.json llama 段）→ 环境变量 → 默认值
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
  unlinkSync,
  renameSync,
  openSync,
  readSync,
  closeSync,
} from 'fs';
import { basename, extname, join } from 'path';
import {
  resolveLlamaBinaryPath,
  resolveLlamaDir,
  resolveLlamaModelsDir,
} from '@openliri/infra/environment';
import {
  LlamaCppServerManager,
  llamaCppServerManager,
  syncLlamaModelsToRegistry,
} from './llamaCppManagerCore';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:llama');

export { probeLlamaNctx } from './llamaCppConfigBase';
export {
  LlamaCppServerManager,
  llamaCppServerManager,
  syncLlamaModelsToRegistry,
} from './llamaCppManagerCore';
export {
  LLAMA_VERSION,
  KV_CACHE_TYPE,
  buildArgs,
  resolveSafeContextWindow,
  resolveDownloadVariant,
  resolveDownloadUrl,
  verifySha256,
  EXPECTED_SHA256,
  LLAMACPP_PROVIDER_TYPE,
} from './llamaCppSupport';
export type {
  LlamaServerStatus,
  LlamaKvCacheTier,
  LlamaFlashAttn,
  LlamaServerConfig,
  LlamaServerStatusInfo,
  HealthProbe,
} from './llamaCppSupport';
export {
  validateModelsDir,
  ensureSafeMigrationPath,
} from './LlamaModelsDirGuard.js';

/**
 * 从 llama-server 服务端探测真实 n_ctx（--ctx-size 实际值）
 * llama.cpp 的可用窗口由启动参数决定，DB 应跟随服务端真实值而非配置抄写。
 */

// ============================================================
// 模型迁移功能（Task 2.1）
// ============================================================

/** 迁移进度事件 */
export interface MigrateProgress {
  current: number;
  total: number;
  file: string;
  percent: number;
  phase: 'migrating' | 'skipped' | 'error';
  error?: string;
}

/** 迁移结果 */
export interface LlamaMigrateResponse {
  success: boolean;
  migratedFiles: Array<{
    source: string;
    destination: string;
    size: number;
  }>;
  skippedFiles: string[];
  failedFiles: Array<{
    path: string;
    error: string;
  }>;
  elapsedMs: number;
}

/**
 * 扫描目录下所有 .gguf 文件（递归，带深度限制）
 */
export async function scanGgufFiles(
  dir: string,
  depth: number = 0,
  maxDepth: number = 5
): Promise<string[]> {
  const fs = require('fs/promises');
  const results: string[] = [];

  logger.debug('开始扫描 GGUF 文件', { dir, depth, maxDepth });

  // 超过最大深度则停止递归
  if (depth > maxDepth) {
    logger.debug('达到最大递归深度，停止扫描', { dir, depth });
    return results;
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    logger.debug('读取目录条目', { dir, entryCount: entries.length });

    let ggufCount = 0;
    let dirCount = 0;

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        // 跳过符号链接目录（防止循环引用）
        if (entry.isSymbolicLink?.()) {
          logger.warn('跳过符号链接目录，防止无限递归', { path: fullPath });
          continue;
        }
        dirCount++;
        const subFiles = await scanGgufFiles(fullPath, depth + 1, maxDepth);
        results.push(...subFiles);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.gguf')) {
        results.push(fullPath);
        ggufCount++;
        logger.debug('找到 GGUF 文件', { path: fullPath, size: 'pending' });
      }
    }

    logger.debug('目录扫描完成', {
      dir,
      ggufFound: ggufCount,
      subDirs: dirCount,
      depth,
      totalResults: results.length,
    });
  } catch (err: any) {
    logger.warn('目录扫描失败', {
      dir,
      depth,
      error: err.code || err.message,
      reason:
        err.code === 'ENOENT'
          ? '目录不存在'
          : err.code === 'EACCES'
            ? '无权限'
            : '其他错误',
    });
    // 目录不存在或无权限，静默返回
  }

  return results;
}

/**
 * 模型迁移进度回调类型
 */
export type MigrateProgressCallback = (progress: MigrateProgress) => void;

/**
 * 扩展 LlamaCppServerManager 类，添加迁移方法
 */
declare module './llamaCppManagerCore.js' {
  interface LlamaCppServerManager {
    migrateModels(params: {
      targetDir: string;
      copy: boolean;
      overwrite: boolean;
      onProgress?: MigrateProgressCallback;
      signal?: AbortSignal;
    }): Promise<LlamaMigrateResponse>;
  }
}

// 在 LlamaCppServerManager 类原型上添加 migrateModels 方法
LlamaCppServerManager.prototype.migrateModels = async function (params: {
  targetDir: string;
  copy: boolean;
  overwrite: boolean;
  onProgress?: MigrateProgressCallback;
  signal?: AbortSignal;
}): Promise<LlamaMigrateResponse> {
  const startTime = Date.now();
  const config = this.getConfig();
  const sourceDir = config.modelsDir
    ? resolveLlamaModelsDir(config.modelsDir)
    : resolveLlamaModelsDir();
  const { targetDir, copy, overwrite, onProgress, signal } = params;

  const result: LlamaMigrateResponse = {
    success: true,
    migratedFiles: [],
    skippedFiles: [],
    failedFiles: [],
    elapsedMs: 0,
  };

  logger.info('开始迁移模型文件', {
    sourceDir,
    targetDir,
    mode: copy ? 'copy' : 'move',
    overwrite,
    autoStart: config.autoStart,
  });

  // 1. 获取源目录所有 .gguf 文件
  logger.info('扫描源目录中的 GGUF 文件', { sourceDir });
  const scanStart = Date.now();
  const sourceFiles = await scanGgufFiles(sourceDir, 0, 5);
  const scanDurationMs = Date.now() - scanStart;
  logger.info('扫描完成', {
    sourceDir,
    fileCount: sourceFiles.length,
    scanDurationMs,
  });

  if (sourceFiles.length === 0) {
    logger.info('源目录无 GGUF 文件，无需迁移', { sourceDir });
    result.elapsedMs = Date.now() - startTime;
    return result;
  }

  // 2. 统计源文件总大小
  let totalSizeBytes = 0;
  try {
    for (const f of sourceFiles) {
      totalSizeBytes += statSync(f).size;
    }
  } catch {}
  logger.info('待迁移文件统计', {
    fileCount: sourceFiles.length,
    totalSizeGB: (totalSizeBytes / 1024 ** 3).toFixed(2),
  });

  // 3. 逐文件迁移
  for (let i = 0; i < sourceFiles.length; i++) {
    // 检查是否取消
    if (signal?.aborted) {
      result.success = false;
      logger.info('迁移被用户取消', {
        processed: i,
        total: sourceFiles.length,
        migrated: result.migratedFiles.length,
        skipped: result.skippedFiles.length,
        failed: result.failedFiles.length,
      });
      break;
    }

    const sourcePath = sourceFiles[i];
    const fileName = basename(sourcePath);
    const destPath = join(targetDir, fileName);

    logger.debug('开始处理文件', {
      index: i + 1,
      total: sourceFiles.length,
      fileName,
      sourcePath,
      destPath,
    });

    try {
      // 检查目标是否已存在
      const destExists = existsSync(destPath);

      if (destExists && !overwrite) {
        const existingSize = statSync(destPath).size;
        result.skippedFiles.push(sourcePath);
        logger.debug('文件已存在且不覆盖，跳过', {
          fileName,
          destPath,
          existingSizeGB: (existingSize / 1024 ** 3).toFixed(2),
        });
        onProgress?.({
          current: i + 1,
          total: sourceFiles.length,
          file: fileName,
          percent: Math.round(((i + 1) / sourceFiles.length) * 100),
          phase: 'skipped',
        });
        continue;
      }

      // 获取源文件大小
      const stat = statSync(sourcePath);
      const fileSizeGB = stat.size / 1024 ** 3;

      // 迁移文件
      if (copy) {
        // 复制模式
        logger.debug('复制文件中', { fileName, sizeGB: fileSizeGB.toFixed(2) });
        const fsPromises = require('fs/promises');
        await fsPromises.copyFile(sourcePath, destPath);
      } else {
        // 移动模式（跨磁盘时自动降级）
        try {
          logger.debug('移动文件中', {
            fileName,
            sizeGB: fileSizeGB.toFixed(2),
          });
          renameSync(sourcePath, destPath);
        } catch (err: any) {
          if (err.code === 'EXDEV' || err.code === 'XDEV') {
            // 跨盘符降级：复制 + 删除源
            logger.info('跨磁盘移动已降级为复制+删除', {
              fileName,
              sourcePath,
              destPath,
              errorCode: err.code,
            });
            const fsPromises = require('fs/promises');
            await fsPromises.copyFile(sourcePath, destPath);
            unlinkSync(sourcePath);
            logger.debug('降级迁移完成', { fileName });
          } else {
            logger.error('移动文件失败', {
              fileName,
              sourcePath,
              destPath,
              errorCode: err.code,
              errorMessage: err.message,
            });
            throw err;
          }
        }
      }

      // 验证文件
      const destStat = statSync(destPath);
      result.migratedFiles.push({
        source: sourcePath,
        destination: destPath,
        size: stat.size,
      });

      logger.info('文件迁移成功', {
        fileName,
        sizeGB: fileSizeGB.toFixed(2),
        mode: copy ? 'copy' : 'move',
      });

      // 推送进度
      onProgress?.({
        current: i + 1,
        total: sourceFiles.length,
        file: fileName,
        percent: Math.round(((i + 1) / sourceFiles.length) * 100),
        phase: 'migrating',
      });
    } catch (fileError: any) {
      result.failedFiles.push({
        path: sourcePath,
        error:
          fileError instanceof Error ? fileError.message : String(fileError),
      });
      result.success = false;

      logger.error('文件迁移失败', {
        fileName,
        sourcePath,
        errorCode: fileError.code,
        errorMessage: fileError.message || String(fileError),
        stack: fileError.stack?.slice(0, 200),
      });

      onProgress?.({
        current: i + 1,
        total: sourceFiles.length,
        file: fileName,
        percent: Math.round(((i + 1) / sourceFiles.length) * 100),
        phase: 'error',
        error:
          fileError instanceof Error ? fileError.message : String(fileError),
      });
    }
  }

  result.elapsedMs = Date.now() - startTime;

  logger.info('模型迁移完成', {
    success: result.success,
    sourceDir,
    targetDir,
    migrated: result.migratedFiles.length,
    migratedSizeGB: (
      result.migratedFiles.reduce((s, f) => s + f.size, 0) /
      1024 ** 3
    ).toFixed(2),
    skipped: result.skippedFiles.length,
    failed: result.failedFiles.length,
    elapsedMs: result.elapsedMs,
    failedDetails: result.failedFiles.map((f) => ({
      path: f.path,
      error: f.error.slice(0, 100),
    })),
  });

  return result;
};

/** 全局单例 */
