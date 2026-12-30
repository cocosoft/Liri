/**
 * WikiLinter schema 字段匹配规则与递归 Markdown 枚举（从 WikiLinter 拆出）。
 */
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, basename, dirname, relative } from 'path';
import { load } from 'js-yaml';
import type { FieldDef } from '../schema/SchemaLoader';
import type { LintResult } from './WikiLinter';

/**
 * 递归列出目录下全部 .md 文件（返回相对 wikiDir 的 posix 路径，跳过 . 前缀目录）。
 */
export function listMarkdownFiles(
  wikiDir: string,
  currentDir = wikiDir
): string[] {
  const files: string[] = [];
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    // @ignore-catch — 目录不可读时返回已收集的文件列表
    return files;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listMarkdownFiles(wikiDir, full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(relative(wikiDir, full).replace(/\\/g, '/'));
    }
  }
  return files;
}

/**
 * 规则 5: schema-mismatch（error）
 * 检测 wiki 页面的 frontmatter 字段是否与 schema 定义一致。
 */
export async function checkSchemaFieldMatch(
  wikiDir: string
): Promise<LintResult[]> {
  const results: LintResult[] = [];

  let schemaDir: string;
  try {
    const candidates = [
      join(wikiDir, '.schema'),
      join(dirname(wikiDir), '.schema'),
      join(dirname(dirname(wikiDir)), '.schema'),
    ];
    const found = candidates.find((dir) => existsSync(dir));
    if (!found) {
      return results;
    }
    schemaDir = found;
  } catch {
    // @ignore-catch — 未找到 schema 目录时跳过 schema 规则
    return results;
  }

  const entitiesPath = join(schemaDir, 'entities.yaml');
  if (!existsSync(entitiesPath)) return results;

  let schemaEntities: Array<{
    kind: string;
    fields: Record<string, FieldDef>;
    displayName: string;
  }>;
  try {
    const raw = readFileSync(entitiesPath, 'utf-8');
    const parsed = load(raw) as { entities?: unknown } | null;
    const rawEntities = Array.isArray(parsed?.entities) ? parsed.entities : [];
    schemaEntities = [];
    for (const item of rawEntities) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entity = item as {
        kind?: unknown;
        fields?: unknown;
        displayName?: unknown;
      };
      if (typeof entity.kind !== 'string' || !entity.kind.trim()) continue;
      const fields: Record<string, FieldDef> = {};
      if (
        entity.fields &&
        typeof entity.fields === 'object' &&
        !Array.isArray(entity.fields)
      ) {
        for (const [key, value] of Object.entries(entity.fields)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            fields[key] = value as FieldDef;
          }
        }
      }
      schemaEntities.push({
        kind: entity.kind.trim(),
        fields,
        displayName:
          typeof entity.displayName === 'string' && entity.displayName.trim()
            ? entity.displayName
            : entity.kind.trim(),
      });
    }
  } catch {
    // @ignore-catch — entities.yaml 解析失败转为 schema-mismatch 结果上报
    results.push({
      rule: 'schema-mismatch',
      severity: 'error',
      file: '.schema/entities.yaml',
      message: `entities.yaml 解析失败，无法执行 schema 字段匹配检查`,
    });
    return results;
  }

  const schemaMap = new Map<
    string,
    { fields: Record<string, FieldDef>; displayName: string }
  >();
  for (const entity of schemaEntities) {
    schemaMap.set(entity.kind, {
      fields: entity.fields || {},
      displayName: entity.displayName,
    });
  }

  if (schemaMap.size === 0) return results;

  const files = listMarkdownFiles(wikiDir);

  for (const file of files) {
    if (basename(file) === 'index.md') continue;

    const content = readFileSync(join(wikiDir, file), 'utf-8').replace(
      /^\uFEFF/,
      ''
    );
    const trimmed = content.trim();
    const lines = trimmed.split(/\r?\n/);
    if (lines[0]?.trim() !== '---') continue;

    const endIdx = lines.findIndex(
      (line, idx) => idx > 0 && line.trim() === '---'
    );
    if (endIdx === -1) continue;

    // #2208：用 YAML 解析完整 frontmatter（支持多行标量/块标量/数组）
    const fmFields = new Map<string, string>();
    let kind = '';
    let parsedFrontmatter: unknown;
    try {
      parsedFrontmatter = load(lines.slice(1, endIdx).join('\n'));
    } catch {
      continue;
    }
    if (
      !parsedFrontmatter ||
      typeof parsedFrontmatter !== 'object' ||
      Array.isArray(parsedFrontmatter)
    ) {
      continue;
    }
    for (const [key, rawValue] of Object.entries(
      parsedFrontmatter as Record<string, unknown>
    )) {
      let value = '';
      if (typeof rawValue === 'string') value = rawValue.trim();
      else if (Array.isArray(rawValue))
        value = rawValue.length > 0 ? rawValue.map(String).join(', ') : '';
      else if (rawValue !== undefined && rawValue !== null)
        value = String(rawValue);
      fmFields.set(key, value);
      if (key === 'kind') kind = value;
    }

    if (!kind) continue;

    const entitySchema = schemaMap.get(kind);
    if (!entitySchema) {
      results.push({
        rule: 'schema-mismatch',
        severity: 'error',
        file,
        message: `页面 kind="${kind}" 未在 entities.yaml 中定义（已注册: ${Array.from(schemaMap.keys()).join(', ')}）`,
      });
      continue;
    }

    for (const [fieldName, fieldDef] of Object.entries(entitySchema.fields)) {
      const fieldValue = fmFields.get(fieldName);
      if (
        fieldDef.required &&
        (fieldValue === undefined || fieldValue.trim() === '')
      ) {
        results.push({
          rule: 'schema-mismatch',
          severity: 'error',
          file,
          message: `缺少必填字段 "${fieldName}"（kind="${kind}"，schema 定义: ${entitySchema.displayName}）`,
        });
      }
    }

    const knownFields = new Set([
      'kind',
      'title',
      'description',
      'tags',
      'created',
      'updated',
      ...Object.keys(entitySchema.fields),
    ]);
    for (const fieldName of fmFields.keys()) {
      if (!knownFields.has(fieldName)) {
        results.push({
          rule: 'schema-mismatch',
          severity: 'warning',
          file,
          message: `未知字段 "${fieldName}"（不在 ${kind} 的 schema 定义中）`,
        });
      }
    }
  }

  return results;
}
