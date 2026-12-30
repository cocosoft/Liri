/**
 * MIT License
 * Copyright (c) 2026 Liri
 *
 * 术语表管理器
 *
 * 维护用户自定义术语映射，在翻译 prompt 中注入术语约束。
 * 支持 JSON/CSV 导入导出，内存存储 + JSON 文件持久化。
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';

const logger = getLogger('ai:glossary');
const MAX_GLOSSARY_ENTRIES = 200;

/** 解析一行标准 CSV（支持引号字段、字段内逗号与 "" 转义） */
/** issue #2217：RFC 4180 记录解析，支持引号字段内换行/转义双引号 */
function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.trim() === '') {
      inQuotes = true;
      field = '';
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  return records;
}

/** 术语条目 */
export interface GlossaryEntry {
  sourceLang: string;
  targetLang: string;
  sourceTerm: string;
  targetTerm: string;
}

export class GlossaryManager {
  private static instance: GlossaryManager;

  /** langPair → term mapping */
  private glossaries: Map<
    string,
    {
      sourceLang: string;
      targetLang: string;
      terms: Map<string, string>;
    }
  > = new Map();
  private initialized = false;

  private constructor() {}

  static getInstance(): GlossaryManager {
    if (!GlossaryManager.instance) {
      GlossaryManager.instance = new GlossaryManager();
    }
    return GlossaryManager.instance;
  }

  /**
   * 从持久化文件加载术语表
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      const filePath = this.getStoragePath();
      if (existsSync(filePath)) {
        const raw = readFileSync(filePath, 'utf-8');
        const entries: GlossaryEntry[] = JSON.parse(raw);
        if (!Array.isArray(entries)) {
          throw new Error('术语表数据格式无效');
        }

        for (const entry of entries) {
          this.addEntry(entry);
        }

        logger.info(`术语表已加载: ${entries.length} 条`);
      }
      // 仅成功加载（或文件不存在）才标记已初始化；失败保持未初始化以便修复后重试
      this.initialized = true;
    } catch (err) {
      void handleError(err, {
        module: 'ai:glossary',
        action: 'loadGlossary',
      });
    }
  }

  /**
   * 添加单条术语
   */
  addEntry(entry: GlossaryEntry): boolean {
    const sourceLang = entry?.sourceLang;
    const targetLang = entry?.targetLang;
    const sourceTerm = entry?.sourceTerm;
    const targetTerm = entry?.targetTerm;
    if (
      typeof sourceLang !== 'string' ||
      typeof targetLang !== 'string' ||
      typeof sourceTerm !== 'string' ||
      typeof targetTerm !== 'string' ||
      !sourceLang.trim() ||
      !targetLang.trim() ||
      !sourceTerm.trim() ||
      !targetTerm.trim()
    ) {
      return false;
    }

    const normalized = {
      sourceLang: sourceLang.trim(),
      targetLang: targetLang.trim(),
      sourceTerm: sourceTerm.trim(),
      targetTerm: targetTerm.trim(),
    };
    const pairKey = this.pairKey(normalized.sourceLang, normalized.targetLang);

    let pair = this.glossaries.get(pairKey);
    if (!pair) {
      pair = {
        sourceLang: normalized.sourceLang,
        targetLang: normalized.targetLang,
        terms: new Map(),
      };
      this.glossaries.set(pairKey, pair);
    }

    const langGlossary = pair.terms;
    const isUpdate = langGlossary.has(normalized.sourceTerm);
    if (!isUpdate && langGlossary.size >= MAX_GLOSSARY_ENTRIES) {
      logger.warning(`术语表已满 (${MAX_GLOSSARY_ENTRIES} 条)，忽略新条目`);
      return false;
    }

    langGlossary.set(normalized.sourceTerm, normalized.targetTerm);
    return true;
  }

  /**
   * 批量导入术语（JSON 格式）
   * @param sourceLang 源语言
   * @param targetLang 目标语言
   * @param entries 术语映射 { sourceTerm: targetTerm }
   */
  importJSON(
    sourceLang: string,
    targetLang: string,
    entries: Record<string, string>
  ): void {
    for (const [sourceTerm, targetTerm] of Object.entries(entries)) {
      this.addEntry({ sourceLang, targetLang, sourceTerm, targetTerm });
    }
  }

  /**
   * 批量导入术语（CSV 格式）
   * CSV 格式: sourceLang,targetLang,sourceTerm,targetTerm
   */
  importCSV(csv: string): number {
    const records = parseCsvRecords(csv.replace(/^\uFEFF/, ''));
    let count = 0;

    for (const rawParts of records) {
      const parts = rawParts.map((part) => part.trim());
      if (parts.length < 4) continue;
      if (parts.every((part) => !part)) continue;
      // 跳过标题行（不区分大小写，兼容 BOM 已移除后的表头）
      if (
        parts[0].toLowerCase() === 'sourcelang' &&
        parts[1].toLowerCase() === 'targetlang'
      ) {
        continue;
      }

      const [sourceLang, targetLang, sourceTerm, targetTerm] = parts;
      if (!sourceLang || !targetLang || !sourceTerm || !targetTerm) continue;

      if (this.addEntry({ sourceLang, targetLang, sourceTerm, targetTerm })) {
        count++;
      }
    }

    return count;
  }

  /**
   * 获取所有术语条目
   */
  getAllEntries(): GlossaryEntry[] {
    const result: GlossaryEntry[] = [];

    for (const pair of this.glossaries.values()) {
      for (const [sourceTerm, targetTerm] of pair.terms) {
        result.push({
          sourceLang: pair.sourceLang,
          targetLang: pair.targetLang,
          sourceTerm,
          targetTerm,
        });
      }
    }

    return result;
  }

  /**
   * 构建术语表 prompt 注入文本
   *
   * 在 system prompt 之后、user message 之前插入，
   * 格式为 "Glossary: sourceTerm → targetTerm (one per line)"
   */
  buildGlossaryPrompt(sourceLang: string, targetLang: string): string {
    const pairKey = this.pairKey(sourceLang, targetLang);
    const langGlossary = this.glossaries.get(pairKey)?.terms;

    if (!langGlossary || langGlossary.size === 0) {
      return '';
    }

    const lines: string[] = [
      '',
      'Use the following term translations (higher priority than general rules):',
    ];

    for (const [sourceTerm, targetTerm] of langGlossary) {
      lines.push(
        `  ${JSON.stringify(sourceTerm)} → ${JSON.stringify(targetTerm)}`
      );
    }

    return lines.join('\n');
  }

  /**
   * 移除某语言对的全部术语
   */
  removePair(sourceLang: string, targetLang: string): void {
    const pairKey = this.pairKey(sourceLang, targetLang);
    this.glossaries.delete(pairKey);
  }

  /**
   * 清空所有术语表
   */
  clear(): void {
    this.glossaries.clear();
  }

  /**
   * 获取术语表条目总数
   */
  get size(): number {
    let count = 0;
    for (const pair of this.glossaries.values()) {
      count += pair.terms.size;
    }
    return count;
  }

  /**
   * 持久化到 JSON 文件
   */
  async save(): Promise<void> {
    try {
      const entries = this.getAllEntries();
      const filePath = this.getStoragePath();
      // issue #2543：临时文件 + 原子重命名，写入失败保留旧术语表
      await writeFileAtomic(filePath, JSON.stringify(entries, null, 2));
      logger.info(`术语表已保存: ${entries.length} 条`);
    } catch (err) {
      void handleError(err, {
        module: 'ai:glossary',
        action: 'saveGlossary',
      });
      throw err;
    }
  }

  /**
   * 导出为 JSON 对象
   */
  exportJSON(sourceLang: string, targetLang: string): Record<string, string> {
    const pairKey = this.pairKey(sourceLang, targetLang);
    const langGlossary = this.glossaries.get(pairKey)?.terms;

    if (!langGlossary) return {};

    const result: Record<string, string> = {};
    for (const [k, v] of langGlossary) {
      result[k] = v;
    }
    return result;
  }

  // ── 私有方法 ──────────────────────────────

  private pairKey(sourceLang: string, targetLang: string): string {
    // issue #2504：语言 code 可能含冒号，使用 JSON 元组编码避免歧义
    return JSON.stringify([sourceLang, targetLang]);
  }

  private getStoragePath(): string {
    const dataDir = resolveDataSubDir('glossary');
    return join(dataDir, 'glossary.json');
  }
}
