/**
 * SchemaLoader 数组含 null/非对象条目回归（issue #2246）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SchemaLoader } from '@openliri/knowledge/schema/SchemaLoader';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('SchemaLoader 无效条目容错（issue #2246）', () => {
  it('跳过数组中的 null/非对象条目，保留同文件合法定义', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-schema-null-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'entities.yaml'),
      `entities:
  - null
  - kind: person
    displayName: 人
    description: desc
    fields: {}
`
    );
    writeFileSync(
      join(dir, 'edges.yaml'),
      `edges:
  - null
  - type: related
    displayName: 相关
    endpoints: { from: '*', to: '*' }
    direction: directed
`
    );
    writeFileSync(
      join(dir, 'records.yaml'),
      `records:
  - null
  - type: contract
    displayName: 合同
    description: desc
    primaryKey: id
    fields:
      id: { type: string, required: true }
`
    );
    writeFileSync(
      join(dir, 'rules.yaml'),
      `rules:
  - null
  - kind: policy
    displayName: 规则
    description: desc
    strengths: [mandatory]
`
    );
    writeFileSync(
      join(dir, 'xref.yaml'),
      `xref:
  - null
  - from: created
    to: references
    auto: true
`
    );
    const loader = new SchemaLoader(dir);
    expect((await loader.loadEntities()).has('person')).toBe(true);
    expect((await loader.loadEdges()).has('related')).toBe(true);
    expect((await loader.loadRecords()).has('contract')).toBe(true);
    expect((await loader.loadRules()).has('policy')).toBe(true);
    expect(await loader.loadXref()).toHaveLength(1);
  });
});
