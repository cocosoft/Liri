import { promises as fs } from 'fs';
import { basename, join } from 'path';
import matter from 'gray-matter';
import { normalizeMemoryTags } from '../utils/MemoryTags';
import { normalizeMemorySessionId } from '../utils/MemorySessionId';

/** GitHub #559：严格日期解析（非法/缺失回退有效 Date，可选非法日期忽略） */
function parseDateValue(value: unknown, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function parseOptionalDateValue(value: unknown): Date | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
import type { Memory } from '../types/Memory';
import { createMemoryMetadata, type RuleNote } from '../types/MemoryMetadata';
import { isValidMemoryType } from '../types/MemoryType';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('memory:scanners:memoryScanner');

/**
 * 记忆扫描器接口
 */
export interface MemoryScanner {
  // 扫描记忆目录
  scan(directory: string): Promise<Memory[]>;

  // 按类型扫描记忆目录
  scanByType(directory: string, type: string): Promise<Memory[]>;

  // 解析记忆文件
  parseMemoryFile(filePath: string): Promise<Memory | null>;

  // 验证记忆格式
  validateMemory(memory: Memory): boolean;

  // 提取记忆元数据
  extractMetadata(content: string): unknown;
}

/**
 * 记忆扫描器实现
 */
export class MemoryScannerImpl implements MemoryScanner {
  /**
   * 扫描记忆目录
   * @param directory 记忆目录路径
   * @returns 记忆列表
   */
  async scan(directory: string): Promise<Memory[]> {
    const memories: Memory[] = [];

    try {
      // 检查目录是否存在
      const exists = await fs
        .stat(directory)
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        return memories;
      }

      // 兼容两种布局：
      // ① 扁平目录（旧布局）：`<directory>/*.md`
      // ② nested 布局（任务 4）：`<directory>/global/*.md` 与
      //    `<directory>/sessions/<sessionId>/*.md`
      // 仅扫描这些明确的目录层级，不递归 wiki / .trash 等非记忆目录。
      const seenIds = new Set<string>();
      await this.collectFromDirectory(directory, memories, seenIds);
      await this.collectFromDirectory(
        join(directory, 'global'),
        memories,
        seenIds
      );

      const sessionsDir = join(directory, 'sessions');
      try {
        const sessionDirs = await fs.readdir(sessionsDir, {
          withFileTypes: true,
        });
        for (const entry of sessionDirs) {
          if (!entry.isDirectory()) continue;
          await this.collectFromDirectory(
            join(sessionsDir, entry.name),
            memories,
            seenIds
          );
        }
      } catch {
        // sessions/ 不存在或不可读 ⇒ 无需扫描
      }
    } catch (error) {
      await handleError(error, {
        module: 'memory:scanners:scanner',
        action: 'scan_directory',
      });
    }

    return memories;
  }

  /**
   * 读取单个目录下的直接 `.md` 记忆文件（不递归子目录），跳过 MEMORY.md。
   */
  private async collectFromDirectory(
    directory: string,
    memories: Memory[],
    seenIds: Set<string>
  ): Promise<void> {
    let files: string[];
    try {
      files = await fs.readdir(directory);
    } catch {
      // 目录不存在或不可读 ⇒ 跳过
      return;
    }

    for (const file of files) {
      if (!file.endsWith('.md') || file === 'MEMORY.md') continue;
      const memory = await this.parseMemoryFile(join(directory, file));
      if (memory && this.validateMemory(memory) && !seenIds.has(memory.id)) {
        seenIds.add(memory.id);
        memories.push(memory);
      }
    }
  }

  /**
   * 按类型扫描记忆目录
   * @param directory 记忆目录路径
   * @param type 记忆类型
   * @returns 指定类型的记忆列表
   */
  async scanByType(directory: string, type: string): Promise<Memory[]> {
    const allMemories = await this.scan(directory);
    return allMemories.filter((memory) => memory.metadata.type === type);
  }

  /**
   * 解析记忆文件
   * @param filePath 记忆文件路径
   * @returns 记忆对象或null
   */
  async parseMemoryFile(filePath: string): Promise<Memory | null> {
    try {
      // 读取文件内容
      const content = await fs.readFile(filePath, 'utf-8');

      // 解析frontmatter
      const { data, content: memoryContent } = matter(content);

      // GitHub #559：非法日期回退，避免 validateMemory 判无效导致整条记忆被静默丢弃
      const now = new Date();
      const createdAt = parseDateValue(data.createdAt, now);
      const updatedAt = parseDateValue(data.updatedAt, createdAt);
      const expiresAt = parseOptionalDateValue(data.expiresAt);
      const verifiedAt = parseOptionalDateValue(data.verifiedAt);
      const ruleTestedAt = data.ruleNote
        ? parseOptionalDateValue(
            (data.ruleNote as { testedAt?: unknown }).testedAt
          )
        : undefined;

      // 构建记忆对象
      const memory: Memory = {
        // GitHub #403：文件名是磁盘主键，不被不一致的 frontmatter id 覆盖
        id: basename(filePath, '.md') || data.id || '',
        content: memoryContent.trim(),
        metadata: createMemoryMetadata({
          name: data.name || 'Untitled Memory',
          description: data.description || '',
          type: data.type || 'user',
          createdAt,
          updatedAt,
          tags: normalizeMemoryTags(data.tags),
          priority: data.priority,
          importance: data.importance,
          isPinned: data.isPinned,
          expiresAt,
          author: data.author,
          source: data.source,
          sessionId: normalizeMemorySessionId(data.sessionId),
          accessLevel: data.accessLevel,
          encrypted: data.encrypted,
          schemaVersion: data.schemaVersion,
          dreamProcessedAt: data.dreamProcessedAt,
          dreamSource: data.dreamSource,
          dreamRefined: data.dreamRefined,
          deprecatedBy: data.deprecatedBy,
          deprecatedAt: data.deprecatedAt,
          supersedes: data.supersedes,
          verifiedAt,
          accessCount: data.accessCount,
          ruleNote: data.ruleNote
            ? ({
                ...(data.ruleNote as Record<string, unknown>),
                testedAt: ruleTestedAt,
              } as RuleNote)
            : undefined,
        }),
        createdAt,
        updatedAt,
      };

      return memory;
    } catch (error) {
      await handleError(error, {
        module: 'memory:scanners:scanner',
        action: 'parse_memory_file',
        context: { filePath },
      });
      return null;
    }
  }

  /**
   * 验证记忆格式
   * @param memory 记忆对象
   * @returns 是否有效
   */
  validateMemory(memory: Memory): boolean {
    // 验证ID
    if (!memory.id || memory.id.trim() === '') {
      return false;
    }

    // 验证内容
    if (memory.content === undefined || memory.content === null) {
      return false;
    }

    // 验证元数据
    if (!memory.metadata) {
      return false;
    }

    // 验证记忆类型
    if (!isValidMemoryType(memory.metadata.type)) {
      return false;
    }

    // 验证时间戳
    if (
      !(memory.createdAt instanceof Date) ||
      isNaN(memory.createdAt.getTime())
    ) {
      return false;
    }

    if (
      !(memory.updatedAt instanceof Date) ||
      isNaN(memory.updatedAt.getTime())
    ) {
      return false;
    }

    return true;
  }

  /**
   * 提取记忆元数据
   * @param content 文件内容
   * @returns 元数据对象
   */
  async extractMetadata(content: string): Promise<any> {
    try {
      const { data } = matter(content);
      return data;
    } catch (error) {
      await handleError(error, {
        module: 'memory:scanners:scanner',
        action: 'extract_metadata',
      });
      return {};
    }
  }

  /**
   * 扫描单个文件
   * @param filePath 文件路径
   * @returns 记忆对象或null
   */
  async scanFile(filePath: string): Promise<Memory | null> {
    return this.parseMemoryFile(filePath);
  }

  /**
   * 扫描多个文件
   * @param filePaths 文件路径列表
   * @returns 记忆列表
   */
  async scanFiles(filePaths: string[]): Promise<Memory[]> {
    const memories: Memory[] = [];

    for (const filePath of filePaths) {
      const memory = await this.parseMemoryFile(filePath);
      if (memory && this.validateMemory(memory)) {
        memories.push(memory);
      }
    }

    return memories;
  }
}
