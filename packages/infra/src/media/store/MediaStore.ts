/**
 * MediaStore 媒体存储管理
 * 对标 CC 的媒体存储管理能力
 */
import fs from 'fs';
import path from 'path';
import { mimeTypeManager } from '../mime/MimeType';
import { resolveMediaDir } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('media:store:MediaStore');

/**
 * 存储配置
 */
export interface MediaStoreConfig {
  basePath: string;
  maxSize: number;
  organizeByDate: boolean;
}

/**
 * 文件信息
 */
export interface MediaFileInfo {
  path: string;
  size: number;
  mimeType: string;
  createdAt: number;
  checksum?: string;
}

/**
 * 媒体存储管理器
 */
export class MediaStore {
  private config: MediaStoreConfig;
  private readonly explicitBasePath?: string;

  constructor(config?: Partial<MediaStoreConfig>) {
    this.explicitBasePath = config?.basePath;
    this.config = {
      basePath: this.explicitBasePath || resolveMediaDir(),
      maxSize: config?.maxSize || 1024 * 1024 * 1024,
      organizeByDate: config?.organizeByDate !== false,
    };

    fs.mkdirSync(this.getBasePath(), { recursive: true });
  }

  /**
   * 获取存储路径
   */
  /** #2438：category/fileName 必须是单个安全路径段，禁止穿越/绝对路径 */
  private assertSafeSegment(value: string, label: string): void {
    if (
      typeof value !== 'string' ||
      value.trim().length === 0 ||
      value === '.' ||
      value === '..' ||
      value.includes('/') ||
      value.includes('\\') ||
      value.includes('\0') ||
      path.isAbsolute(value)
    ) {
      throw new Error(`Invalid media ${label}: ${String(value)}`);
    }
  }

  getPath(category: string, fileName: string): string {
    this.assertSafeSegment(category, 'category');
    this.assertSafeSegment(fileName, 'fileName');
    let dir = this.getBasePath();

    if (this.config.organizeByDate) {
      const now = new Date();
      dir = path.join(
        dir,
        `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
      );
    }

    dir = path.join(dir, category);
    fs.mkdirSync(dir, { recursive: true });

    return path.join(dir, fileName);
  }

  /**
   * 保存文件
   */
  save(
    category: string,
    fileName: string,
    data: Buffer | string
  ): string | null {
    try {
      const filePath = this.getPath(category, fileName);
      fs.writeFileSync(filePath, data);

      return filePath;
    } catch {
      // @ignore-catch — 保存媒体文件失败时返回 null
      return null;
    }
  }

  /**
   * 复制文件到存储
   */
  copy(sourcePath: string, category: string, fileName?: string): string | null {
    try {
      const targetName = fileName || path.basename(sourcePath);
      const targetPath = this.getPath(category, targetName);

      fs.copyFileSync(sourcePath, targetPath);

      return targetPath;
    } catch {
      // @ignore-catch — 复制媒体文件失败时返回 null
      return null;
    }
  }

  /**
   * 删除文件
   */
  delete(filePath: string): boolean {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);

        return true;
      }

      return false;
    } catch {
      // @ignore-catch — 删除媒体文件失败时返回 false
      return false;
    }
  }

  /**
   * 批量删除文件
   * @returns 各文件删除结果 { filePath: string, deleted: boolean }[]
   */
  deleteBatch(filePaths: string[]): { filePath: string; deleted: boolean }[] {
    return filePaths.map((p) => ({ filePath: p, deleted: this.delete(p) }));
  }

  /**
   * 获取文件信息
   */
  getInfo(filePath: string): MediaFileInfo | null {
    try {
      if (!fs.existsSync(filePath)) return null;

      const stat = fs.statSync(filePath);
      // Issue #1438：目录/设备等非常规文件不是媒体文件
      if (!stat.isFile()) return null;

      return {
        path: filePath,
        size: stat.size,
        mimeType: mimeTypeManager.getType(filePath),
        createdAt: stat.birthtimeMs,
      };
    } catch {
      // @ignore-catch — 读取媒体文件信息失败时返回 null
      return null;
    }
  }

  /**
   * 获取存储统计
   */
  getStats(): {
    totalFiles: number;
    totalSize: number;
    categories: Record<string, { count: number; size: number }>;
  } {
    const stats: MediaStore['getStats'] extends (...args: unknown[]) => infer R
      ? R
      : never = {
      totalFiles: 0,
      totalSize: 0,
      categories: {},
    };

    try {
      this.walkDir(
        this.getBasePath(),
        stats as {
          totalFiles: number;
          totalSize: number;
          categories: Record<string, { count: number; size: number }>;
        }
      );
    } catch (err) {
      void handleError(err, { module: 'media:store', action: 'catch_error' });
    }

    return stats as {
      totalFiles: number;
      totalSize: number;
      categories: Record<string, { count: number; size: number }>;
    };
  }

  /**
   * 清理空目录
   */
  cleanupEmptyDirs(): number {
    let cleaned = 0;

    try {
      cleaned = this.removeEmptyDirs(this.getBasePath());
    } catch (err) {
      void handleError(err, { module: 'media:store', action: 'catch_error' });
    }

    return cleaned;
  }

  /**
   * 获取当前生效的存储基目录（Issue #1253：未显式配置时跟随运行期数据目录切换）
   */
  getBasePath(): string {
    return this.explicitBasePath || resolveMediaDir();
  }

  /**
   * 递归遍历目录
   */
  private walkDir(
    dir: string,
    stats: {
      totalFiles: number;
      totalSize: number;
      categories: Record<string, { count: number; size: number }>;
    }
  ): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        this.walkDir(fullPath, stats);
      } else if (entry.isFile()) {
        const size = fs.statSync(fullPath).size;
        const category = path.basename(path.dirname(fullPath));

        stats.totalFiles++;
        stats.totalSize += size;

        if (!stats.categories[category]) {
          stats.categories[category] = { count: 0, size: 0 };
        }

        stats.categories[category].count++;
        stats.categories[category].size += size;
      }
    }
  }

  /**
   * 递归删除空目录
   */
  private removeEmptyDirs(dir: string): number {
    let count = 0;

    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory()) {
        count += this.removeEmptyDirs(path.join(dir, entry.name));
      }
    }

    const remaining = fs.readdirSync(dir);

    if (remaining.length === 0 && dir !== this.getBasePath()) {
      fs.rmdirSync(dir);
      count++;
    }

    return count;
  }
}

export const mediaStore = new MediaStore();
