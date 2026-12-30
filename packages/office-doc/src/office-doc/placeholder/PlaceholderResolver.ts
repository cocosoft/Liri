/**
 * 占位符解析器（设计方案 §4.3 v0.4 增强）
 *
 * 格式：![图片描述](GENERATE:id=img-1;prompt=提示词)
 *
 * 特性：
 *  - id 字段：同 id 图片只生成一次，多节点引用同一张图时复用
 *  - prompt 字段支持括号与分号；解析以换行 / 下一个 `![` 为边界，取边界前最后一个
 *    `)` 作为闭合符，`raw` 包含完整占位符（含末尾 `)`）以便替换时不残留字符
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import type { ImagePlaceholder } from '../types/outline';

const logger = getLogger('doc:placeholderResolver');

const PLACEHOLDER_START = '![';
const GENERATE_PREFIX = '(GENERATE:';

// ─── 解析 ──────────────────────────────────────────────

/**
 * 从文本中解析所有图片占位符
 *
 * 解析规则：
 *  - `![` 起始，`]` 后紧跟 `(GENERATE:`
 *  - body 以换行或下一个 `![` 为边界，在该边界前取最后一个 `)` 作为闭合符
 *    （因此 prompt 内可含括号与分号），不跨行
 *  - 必须包含 `id` 和 `prompt` 字段
 *
 * @returns 占位符列表（按出现顺序）
 */
export function parsePlaceholders(text: string): ImagePlaceholder[] {
  const results: ImagePlaceholder[] = [];
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const start = text.indexOf(PLACEHOLDER_START, searchFrom);
    if (start === -1) break;
    const descEnd = text.indexOf(']', start + PLACEHOLDER_START.length);
    if (descEnd === -1) break;
    if (!text.startsWith(GENERATE_PREFIX, descEnd + 1)) {
      searchFrom = start + PLACEHOLDER_START.length;
      continue;
    }

    const bodyStart = descEnd + 1 + GENERATE_PREFIX.length;
    const bodyEnd = findPlaceholderEnd(text, bodyStart);
    if (bodyEnd === -1) {
      logger.warn('placeholderResolver:unclosed', {
        raw: text.slice(start, start + 100),
      });
      searchFrom = start + PLACEHOLDER_START.length;
      continue;
    }

    const raw = text.slice(start, bodyEnd + 1);
    const description = text.slice(start + PLACEHOLDER_START.length, descEnd);
    const body = text.slice(bodyStart, bodyEnd);
    const fields = parseFields(body);
    const id = fields.get('id');
    const prompt = fields.get('prompt');

    if (!id || !prompt) {
      logger.warn('placeholderResolver:missing_fields', {
        raw: raw.slice(0, 100),
        hasId: !!id,
        hasPrompt: !!prompt,
      });
      searchFrom = bodyEnd + 1;
      continue;
    }

    results.push({
      raw,
      description,
      id,
      prompt,
    });
    searchFrom = bodyEnd + 1;
  }

  return results;
}

/**
 * 找到 GENERATE body 的结束 `)`。
 *
 * 以换行或下一个占位符 `![` 为边界，取边界前最后一个 `)`；这样 prompt 内的
 * 任意括号（含不平衡括号）与分号都不会提前截断占位符。未找到闭合符返回 -1。
 */
function findPlaceholderEnd(text: string, bodyStart: number): number {
  let closing = -1;
  for (let i = bodyStart; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') break;
    if (ch === '!' && text.startsWith('![', i)) break;
    if (ch === ')') closing = i;
  }
  return closing;
}

/**
 * 解析 GENERATE: 后的字段体（`id=...;prompt=...`）。
 *
 * 只把 `id` / `prompt` 当作字段分隔符：prompt 自身可以包含任意分号，
 * 例如 `prompt=画图;带注释` 不会被拆断。
 */
function parseFields(body: string): Map<string, string> {
  const fields = new Map<string, string>();
  const fieldStartRe = /(?:^|;)(id|prompt)=/g;
  let current: { key: string; valueStart: number } | null = null;
  let match: RegExpExecArray | null;

  while ((match = fieldStartRe.exec(body)) !== null) {
    if (current) {
      fields.set(
        current.key,
        body.slice(current.valueStart, match.index).trim()
      );
    }
    current = {
      key: match[1]!,
      valueStart: fieldStartRe.lastIndex,
    };
  }
  if (current) {
    fields.set(current.key, body.slice(current.valueStart).trim());
  }

  return fields;
}

// ─── 替换 ──────────────────────────────────────────────

/**
 * 将文本中的占位符替换为实际图片路径
 *
 * @param text 含占位符的文本
 * @param imageCache id → filePath 映射
 * @returns 替换后的文本 + 未命中缓存的占位符列表（需生成）
 */
export function replacePlaceholders(
  text: string,
  imageCache: Map<string, string>
): {
  replaced: string;
  missed: ImagePlaceholder[];
} {
  const placeholders = parsePlaceholders(text);
  const missed: ImagePlaceholder[] = [];

  let replaced = text;
  for (const ph of placeholders) {
    const filePath = imageCache.get(ph.id);
    if (filePath) {
      // 替换为 Markdown 图片语法；用函数 replacer 避免 path 中的 `$&` 等被当作替换模式。
      // raw 已包含闭合 `)`，替换后不会残留额外右括号。
      const replacement = `![${ph.description}](${filePath})`;
      replaced = replaced.replace(ph.raw, () => replacement);
      logger.debug('placeholderResolver:replaced', {
        id: ph.id,
        filePath,
      });
    } else {
      missed.push(ph);
      logger.debug('placeholderResolver:missed', {
        id: ph.id,
        prompt: ph.prompt.slice(0, 50),
      });
    }
  }

  return { replaced, missed };
}

// ─── 去重 ──────────────────────────────────────────────

/**
 * 按占位符 id 去重，返回需要生成图片的唯一占位符列表
 * 同 id 的多个占位符只保留首个（其余复用）
 */
export function deduplicatePlaceholders(
  placeholders: ImagePlaceholder[]
): ImagePlaceholder[] {
  const seen = new Set<string>();
  const unique: ImagePlaceholder[] = [];

  for (const ph of placeholders) {
    if (!seen.has(ph.id)) {
      seen.add(ph.id);
      unique.push(ph);
    }
  }

  return unique;
}

// ─── 占位符生成 ────────────────────────────────────────

/**
 * 为大纲节点生成占位符文本
 * 阶段①大纲生成时，imageHint 非空的节点自动分配占位符 id
 */
export function buildPlaceholderText(
  description: string,
  id: string,
  prompt: string
): string {
  return `![${description}](GENERATE:id=${id};prompt=${prompt})`;
}

/**
 * 生成唯一占位符 ID
 */
let placeholderCounter = 0;
export function generatePlaceholderId(): string {
  placeholderCounter++;
  return `img-${Date.now()}-${placeholderCounter}`;
}
