/**
 * T6：变体编译期裁剪与跨宿主接入文档/冒烟脚本门禁。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { VARIANT_MATRIX } from '../../scripts/variant-matrix';

const REPO_ROOT = join(import.meta.dir, '../../..');

describe('office/media 变体裁剪（T6）', () => {
  it('core / personal / coding / headless 物理裁剪 DROP_OFFICE + DROP_MEDIA', () => {
    for (const variant of ['core', 'personal', 'coding', 'headless'] as const) {
      expect(VARIANT_MATRIX[variant].buildFeatures).toContain('DROP_OFFICE');
      expect(VARIANT_MATRIX[variant].buildFeatures).toContain('DROP_MEDIA');
      expect(VARIANT_MATRIX[variant].excludeFeatures).toContain('DOC_MODULE');
      expect(VARIANT_MATRIX[variant].excludeFeatures).toContain('MAIL_MODULE');
      expect(VARIANT_MATRIX[variant].excludeFeatures).toContain(
        'CALENDAR_MODULE'
      );
    }
    expect(VARIANT_MATRIX.enterprise.buildFeatures).not.toContain(
      'DROP_OFFICE'
    );
    expect(VARIANT_MATRIX.enterprise.buildFeatures).not.toContain('DROP_MEDIA');
  });

  it('构建脚本显式传入 DROP_OFFICE / DROP_MEDIA', () => {
    const pkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'app/package.json'), 'utf8')
    ) as { scripts: Record<string, string> };
    for (const script of [
      'build:core:bundle',
      'build:headless',
      'build:win:coding',
      'build:mac',
      'build:linux',
      'build:bundle',
    ]) {
      expect(pkg.scripts[script]).toContain('--feature=DROP_OFFICE');
      expect(pkg.scripts[script]).toContain('--feature=DROP_MEDIA');
    }
  });

  it('跨宿主接入文档与独立 MCP 冒烟脚本存在且覆盖关键约定', () => {
    const docPath = join(REPO_ROOT, 'docs/office-media-mcp/README.md');
    const smokePath = join(REPO_ROOT, 'app/scripts/smoke-office-media-mcp.ts');
    expect(existsSync(docPath)).toBe(true);
    expect(existsSync(smokePath)).toBe(true);
    const doc = readFileSync(docPath, 'utf8');
    for (const token of [
      'office-mcp',
      'media-mcp',
      'doc_generate',
      'office_edit',
      'tools/resources/prompts',
      'OFFICE_MCP_WORKSPACE_ROOT',
      'MEDIA_MCP_DOMAIN',
      'workspace_escape',
      'no base64',
      'DROP_OFFICE',
      'DROP_MEDIA',
    ]) {
      expect(doc).toContain(token);
    }
  });
});
