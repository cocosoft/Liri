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
 * 结构化 Wiki 渲染器 — WikiRenderer
 *
 * 根据 schema + 实体数据 + 关联边，渲染为带 frontmatter 的结构化
 * Markdown 页面。与现有的 KnowledgeCompiler 互补：
 *   - KnowledgeCompiler：自由文本 raw → 自由格式 wiki（LLM 驱动）
 *   - WikiRenderer：结构化数据 → 带 frontmatter 的 wiki（模板驱动）
 */

import type { Edge } from '../graph/KnowledgeGraph';
import type { EntitySchema } from '../schema/SchemaLoader';

/**
 * 待渲染实体输入
 */
export interface RenderEntityInput {
  /** 实体类型标识 */
  kind: string;
  /** 实体 ID */
  id: string;
  /** 实体字段值 */
  fields: Record<string, unknown>;
  /** 入边列表（指向该实体的关系） */
  inboundEdges?: Edge[];
  /** 出边列表（从该实体出发的关系） */
  outboundEdges?: Edge[];
  /** 实体 schema */
  schema?: EntitySchema;
}

/**
 * 索引统计信息
 */
export interface IndexStats {
  /** 按类型统计的实体数量 */
  byKind: Record<string, number>;
  /** 最近编辑列表 */
  recentEdits: Array<{
    id: string;
    title: string;
    updatedAt: number;
  }>;
}

/** 由 render() 统一输出的 frontmatter 保留键，实体 fields 不得覆盖 */
const RESERVED_FRONTMATTER_KEYS = new Set([
  'id',
  'kind',
  'title',
  'created_at',
  'updated_at',
  'inbound_edges',
  'outbound_edges',
  'content',
]);

/** issue #2538：Markdown 表格单元格转义（竖线/换行/反斜杠） */
function escapeMarkdownTableCell(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ');
}

/**
 * Wiki 渲染器
 * 将结构化实体数据渲染为带 frontmatter 的 Markdown 文件
 */
export class WikiRenderer {
  /**
   * @param _templateDir 兼容旧构造签名；当前版本统一使用内建模板
   */
  constructor(_templateDir?: string) {
    void _templateDir;
  }

  /**
   * 渲染单个实体为结构化 Markdown
   * @param input 实体渲染输入
   * @returns 完整的 .md 文件内容（含 frontmatter）
   */
  async render(input: RenderEntityInput): Promise<string> {
    const safeInput =
      input && typeof input === 'object' ? input : ({} as RenderEntityInput);
    const fields =
      safeInput.fields &&
      typeof safeInput.fields === 'object' &&
      !Array.isArray(safeInput.fields)
        ? safeInput.fields
        : {};
    const id = typeof safeInput.id === 'string' ? safeInput.id : '';
    const kind = typeof safeInput.kind === 'string' ? safeInput.kind : '';
    const title =
      typeof fields.title === 'string' && fields.title ? fields.title : id;
    const inboundEdges = Array.isArray(safeInput.inboundEdges)
      ? safeInput.inboundEdges
      : [];
    const outboundEdges = Array.isArray(safeInput.outboundEdges)
      ? safeInput.outboundEdges
      : [];
    const now = new Date().toISOString();
    const lines: string[] = [];

    // frontmatter
    lines.push('---');
    lines.push(this.formatFrontmatterValue('id', id));
    lines.push(this.formatFrontmatterValue('kind', kind));
    lines.push(this.formatFrontmatterValue('title', title));
    lines.push(`created_at: ${now}`);
    lines.push(`updated_at: ${now}`);

    // 将字段写入 frontmatter（issue #2525：保留键跳过，避免覆盖实体元数据）
    for (const [key, value] of Object.entries(fields)) {
      if (RESERVED_FRONTMATTER_KEYS.has(key)) continue;
      if (value === undefined || value === null) continue;
      lines.push(this.formatFrontmatterValue(key, value));
    }

    // 边统计
    const inCount = inboundEdges.length;
    const outCount = outboundEdges.length;
    if (inCount > 0 || outCount > 0) {
      lines.push(`inbound_edges: ${inCount}`);
      lines.push(`outbound_edges: ${outCount}`);
    }

    lines.push('---');
    lines.push('');

    // 标题
    const displayName = safeInput.schema?.displayName || kind;
    lines.push(`# ${title}`);
    lines.push('');

    // 类型标签
    lines.push(`> **类型**: ${displayName} | **ID**: \`${id}\``);
    lines.push('');

    // 描述（取自 content 字段或 schema 描述）
    const content =
      typeof fields.content === 'string' ? fields.content : undefined;
    if (content) {
      lines.push(content);
      lines.push('');
    }

    // 出边列表
    if (outboundEdges.length > 0) {
      lines.push('## 关联（出边）');
      lines.push('');
      for (const edge of outboundEdges) {
        if (!edge || typeof edge !== 'object') continue;
        lines.push(`- **${edge.type}** → [[${edge.to}]]`);
        const attrs = edge.attributes;
        if (
          attrs &&
          typeof attrs === 'object' &&
          !Array.isArray(attrs) &&
          Object.keys(attrs).length > 0
        ) {
          lines.push(`  - 属性: ${this.safeStringifyScalar(attrs)}`);
        }
      }
      lines.push('');
    }

    // 入边列表
    if (inboundEdges.length > 0) {
      lines.push('## 被关联（入边）');
      lines.push('');
      for (const edge of inboundEdges) {
        if (!edge || typeof edge !== 'object') continue;
        lines.push(`- [[${edge.from}]] → **${edge.type}**`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * 渲染 index.md 索引页
   * @param stats 索引统计信息
   * @returns index.md 文件内容
   */
  async renderIndex(stats: IndexStats): Promise<string> {
    const byKind =
      stats &&
      typeof stats === 'object' &&
      stats.byKind &&
      typeof stats.byKind === 'object' &&
      !Array.isArray(stats.byKind)
        ? stats.byKind
        : {};
    const rawRecentEdits =
      stats && Array.isArray(stats.recentEdits) ? stats.recentEdits : [];
    const recentEdits = rawRecentEdits.filter(
      (e): e is IndexStats['recentEdits'][number] =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as { id?: unknown }).id === 'string' &&
        (e as { id: string }).id.length > 0
    );
    const lines: string[] = [];

    lines.push('---');
    lines.push('id: index');
    lines.push('kind: index');
    lines.push('title: 知识库索引');
    lines.push('---');
    lines.push('');
    lines.push('# 📚 知识库索引');
    lines.push('');
    lines.push('## 按类型统计');
    lines.push('');
    lines.push('| 类型 | 数量 |');
    lines.push('|------|:----:|');

    for (const [kind, count] of Object.entries(byKind)) {
      lines.push(
        `| ${escapeMarkdownTableCell(kind)} | ${escapeMarkdownTableCell(String(count))} |`
      );
    }

    if (recentEdits.length > 0) {
      lines.push('');
      lines.push('## 最近更新');
      lines.push('');
      lines.push('| 页面 | 更新时间 |');
      lines.push('|------|---------|');

      const sorted = [...recentEdits].sort((a, b) => {
        const ta = Number.isFinite(a?.updatedAt) ? a.updatedAt : 0;
        const tb = Number.isFinite(b?.updatedAt) ? b.updatedAt : 0;
        return tb - ta;
      });
      for (const edit of sorted.slice(0, 20)) {
        const d = new Date(edit?.updatedAt);
        const date = Number.isNaN(d.getTime())
          ? ''
          : d.toISOString().slice(0, 10);
        lines.push(
          `| [[${escapeMarkdownTableCell(String(edit?.id ?? ''))}]] | ${escapeMarkdownTableCell(date)} |`
        );
      }
    }

    lines.push('');
    return lines.join('\n');
  }

  /**
   * 将字段值格式化为 frontmatter YAML 行
   */
  private formatFrontmatterValue(key: string, value: unknown): string {
    // issue #2091：字段名含换行/非法字符时使用 YAML 双引号安全编码
    const safeKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
    if (typeof value === 'string') {
      // 统一 YAML 双引号安全序列化（处理换行/特殊标量/引号/反斜杠）
      return `${safeKey}: ${JSON.stringify(value)}`;
    }

    if (typeof value === 'number') {
      return `${safeKey}: ${Number.isFinite(value) ? value : 'null'}`;
    }

    if (typeof value === 'boolean') {
      return `${safeKey}: ${value}`;
    }

    if (Array.isArray(value)) {
      const items = value
        .map((v) => JSON.stringify(this.safeStringValue(v)))
        .join(', ');
      return `${safeKey}: [${items}]`;
    }

    return `${safeKey}: ${this.safeStringifyScalar(value)}`;
  }

  private safeStringValue(value: unknown): string {
    try {
      return String(value);
    } catch {
      return '[unserializable]';
    }
  }

  private safeStringifyScalar(value: unknown): string {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = undefined;
    }
    if (serialized === undefined) {
      return JSON.stringify(this.safeStringValue(value));
    }
    return serialized;
  }

  /**
   * 将 FieldDef 描述渲染为 Markdown 表格行
   * @param schema 实体 schema
   * @returns Markdown 字段文档
   */
  renderFieldDoc(schema: EntitySchema): string {
    const safeSchema =
      schema && typeof schema === 'object' ? schema : ({} as EntitySchema);
    const fields =
      safeSchema.fields &&
      typeof safeSchema.fields === 'object' &&
      !Array.isArray(safeSchema.fields)
        ? safeSchema.fields
        : {};
    const displayName =
      typeof safeSchema.displayName === 'string' ? safeSchema.displayName : '';
    const kind = typeof safeSchema.kind === 'string' ? safeSchema.kind : '';
    const description =
      typeof safeSchema.description === 'string' ? safeSchema.description : '';
    const lines: string[] = [];
    lines.push(`### ${displayName}（${kind}）`);
    lines.push('');
    lines.push(description);
    lines.push('');
    lines.push('| 字段 | 类型 | 必填 | 描述 |');
    lines.push('|------|------|:----:|------|');

    for (const [name, rawDef] of Object.entries(fields)) {
      const def =
        rawDef && typeof rawDef === 'object'
          ? (rawDef as {
              type?: unknown;
              required?: unknown;
              description?: unknown;
            })
          : {};
      const required = def.required ? '是' : '否';
      const desc = typeof def.description === 'string' ? def.description : '';
      const type = typeof def.type === 'string' ? def.type : '';
      lines.push(
        `| ${escapeMarkdownTableCell(name)} | ${escapeMarkdownTableCell(type)} | ${escapeMarkdownTableCell(required)} | ${escapeMarkdownTableCell(desc)} |`
      );
    }

    lines.push('');
    return lines.join('\n');
  }
}
