import matter from 'gray-matter';
import { isAbsolute, join, relative, resolve } from 'path';
import { getFsImplementation } from '@openliri/infra/utils/fsOperations';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('memory:fileService');
import {
  ENTRYPOINT_NAME,
  MAX_ENTRYPOINT_LINES,
  MAX_ENTRYPOINT_BYTES,
  truncateEntrypointContent,
} from './MemoryPromptBuilder.js';

/**
 * Ensure a memory directory exists. Idempotent — called from loadMemoryPrompt
 * (once per session via systemPromptSection cache) so the model can always
 * write without checking existence first.
 */
export async function ensureMemoryDirExists(memoryDir: string): Promise<void> {
  const fs = getFsImplementation();
  try {
    await fs.mkdir(memoryDir, { recursive: true });
  } catch (e) {
    // fs.mkdir already handles EEXIST internally. Anything reaching here is
    // a real problem (EACCES/EPERM/EROFS) — log so --debug shows why.
    logger.debug(`ensureMemoryDirExists failed for ${memoryDir}: ${String(e)}`);
  }
}

/**
 * Log memory directory file/subdir counts asynchronously.
 * Fire-and-forget — doesn't block prompt building.
 */
export function logMemoryDirCounts(
  memoryDir: string,
  baseMetadata: Record<string, unknown>
): void {
  const fs = getFsImplementation();
  void fs.readdir(memoryDir, { withFileTypes: true }).then(
    (dirents) => {
      let fileCount = 0;
      let subdirCount = 0;
      for (const d of dirents) {
        if (d.isFile()) {
          fileCount++;
        } else if (d.isDirectory()) {
          subdirCount++;
        }
      }
      logger.info('Memory directory stats:', {
        ...baseMetadata,
        total_file_count: fileCount,
        total_subdir_count: subdirCount,
      });
    },
    () => {
      // Directory unreadable — log without counts
      logger.info('Memory directory stats:', baseMetadata);
    }
  );
}

/** GitHub #310：记忆文件名安全校验（拒绝绝对路径/穿越/分隔符），并二次确认落在 memoryDir 内 */
function resolveSafeMemoryFilePath(
  memoryDir: string,
  filename: string
): string {
  if (
    !filename ||
    filename.includes('\0') ||
    isAbsolute(filename) ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename === '..' ||
    filename.startsWith('..')
  ) {
    throw new Error(`Unsafe memory filename: ${filename}`);
  }
  const root = resolve(memoryDir);
  const target = resolve(root, filename);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Unsafe memory filename: ${filename}`);
  }
  return target;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function serializeFrontmatterValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  return JSON.stringify(value);
}

/**
 * Read and process MEMORY.md entrypoint file.
 */
export function readMemoryEntrypoint(memoryDir: string): {
  content: string;
  wasTruncated: boolean;
} {
  const fs = getFsImplementation();
  const entrypoint = join(memoryDir, ENTRYPOINT_NAME);

  let entrypointContent = '';
  try {
    entrypointContent = fs.readFileSync(entrypoint, { encoding: 'utf-8' });
  } catch (err) {
    // #2215：仅 ENOENT 视为尚无索引，其他读取错误显式上抛
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
    return {
      content: `Your ${ENTRYPOINT_NAME} is currently empty. When you save new memories, they will appear here.`,
      wasTruncated: false,
    };
  }

  if (entrypointContent.trim()) {
    const t = truncateEntrypointContent(entrypointContent);
    return {
      content: t.content,
      wasTruncated: t.wasLineTruncated || t.wasByteTruncated,
    };
  } else {
    return {
      content: `Your ${ENTRYPOINT_NAME} is currently empty. When you save new memories, they will appear here.`,
      wasTruncated: false,
    };
  }
}

/**
 * Write a memory file with frontmatter.
 */
export async function writeMemoryFile(
  memoryDir: string,
  filename: string,
  frontmatter: Record<string, unknown>,
  content: string
): Promise<void> {
  const fs = getFsImplementation();
  const filePath = resolveSafeMemoryFilePath(memoryDir, filename);

  // Build frontmatter
  const frontmatterLines = ['---'];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value !== undefined && value !== null) {
      frontmatterLines.push(`${key}: ${serializeFrontmatterValue(value)}`);
    }
  }
  frontmatterLines.push('---');
  frontmatterLines.push('');

  // Combine frontmatter and content
  const fullContent = frontmatterLines.join('\n') + content;

  // Write file
  await writeFileAtomic(filePath, fullContent);
}

/**
 * Update MEMORY.md index with a new entry.
 */
export async function updateMemoryIndex(
  memoryDir: string,
  title: string,
  filename: string,
  hook: string
): Promise<void> {
  const fs = getFsImplementation();
  resolveSafeMemoryFilePath(memoryDir, filename);
  const entrypoint = join(memoryDir, ENTRYPOINT_NAME);

  let existingContent = '';
  try {
    existingContent = fs.readFileSync(entrypoint, { encoding: 'utf-8' });
  } catch (err) {
    // #2215：仅 ENOENT 视为尚无索引；其他错误上抛，避免覆盖丢失旧索引
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  // #2159：标题/钩子压成单行并限制长度，防止换行注入伪造索引条目
  const sanitizeIndexText = (text: string): string =>
    text
      .replace(/[\r\n\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  const safeTitle = sanitizeIndexText(title);
  const safeHook = sanitizeIndexText(hook);
  // Create new entry
  const newEntry = `- [${safeTitle}](${filename}) — ${safeHook}`;

  // Check if entry already exists
  if (existingContent.includes(`[${safeTitle}](${filename})`)) {
    // Update existing entry
    const updatedContent = existingContent.replace(
      new RegExp(
        `- \\[${escapeRegExp(safeTitle)}\\]\\(${escapeRegExp(filename)}\\)(?: — .*)?`
      ),
      () => newEntry
    );
    await writeFileAtomic(entrypoint, updatedContent);
  } else {
    // Add new entry
    const updatedContent = existingContent.trim()
      ? `${existingContent.trim()}\n${newEntry}`
      : newEntry;
    await writeFileAtomic(entrypoint, updatedContent);
  }
}

/**
 * Delete a memory file and its index entry.
 */
export async function deleteMemoryFile(
  memoryDir: string,
  filename: string
): Promise<void> {
  const fs = getFsImplementation();
  const filePath = resolveSafeMemoryFilePath(memoryDir, filename);
  const entrypoint = join(memoryDir, ENTRYPOINT_NAME);

  // Delete the file（GitHub #719：仅忽略 ENOENT，其它失败上抛且不改索引）
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  // Remove from index（#2088：仅忽略索引读取 ENOENT，其它读写失败上抛）
  let existingContent: string;
  try {
    existingContent = fs.readFileSync(entrypoint, { encoding: 'utf-8' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  // GitHub #1123：仅删除链接目标为 filename 的索引条目，避免钩子提及误删其它条目
  const entryPattern = new RegExp(
    `^\\s*-\\s*\\[.*\\]\\(${escapeRegExp(filename)}\\)(?:\\s+—.*)?\\s*$`
  );
  const updatedContent = existingContent
    .split('\n')
    .filter((line) => !entryPattern.test(line))
    .join('\n');
  await writeFileAtomic(entrypoint, updatedContent);
}

/**
 * List all memory files in the directory.
 */
export async function listMemoryFiles(memoryDir: string): Promise<
  Array<{
    filename: string;
    type: string;
    title: string;
    description: string;
  }>
> {
  const fs = getFsImplementation();
  const files: Array<{
    filename: string;
    type: string;
    title: string;
    description: string;
  }> = [];

  try {
    const dirents = await fs.readdir(memoryDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (
        dirent.isFile() &&
        dirent.name.endsWith('.md') &&
        dirent.name !== ENTRYPOINT_NAME
      ) {
        const filePath = join(memoryDir, dirent.name);
        const content = await fs.readFile(filePath, { encoding: 'utf-8' });

        // Parse frontmatter（GitHub #708：兼容 Windows CRLF）
        const frontmatterMatch = content.match(
          /^---\r?\n([\s\S]*?)\r?\n---\r?\n/
        );
        if (frontmatterMatch) {
          // GitHub #1093：用 YAML 解析器按真实引号/标量读取，避免单引号/连字符被正则截断
          // GitHub #1111：单文件非法 YAML 只跳过该文件，不中断其余文件遍历
          let parsed: Record<string, unknown>;
          try {
            parsed = matter(content).data as Record<string, unknown>;
          } catch (parseErr) {
            logger.debug('跳过 frontmatter 非法的记忆文件', {
              filename: dirent.name,
              error:
                parseErr instanceof Error ? parseErr.message : String(parseErr),
            });
            continue;
          }
          const asText = (value: unknown): string =>
            typeof value === 'string'
              ? value.trim()
              : typeof value === 'number' || typeof value === 'boolean'
                ? String(value).trim()
                : '';
          const title = asText(parsed.name);
          const type = asText(parsed.type);
          files.push({
            filename: dirent.name,
            type: type || 'unknown',
            title: title || dirent.name.replace('.md', ''),
            description: asText(parsed.description),
          });
        }
      }
    }
  } catch (err) {
    // Directory doesn't exist or is unreadable
  }

  return files;
}
