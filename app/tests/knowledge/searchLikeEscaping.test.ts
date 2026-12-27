/**
 * Issue #141：检索 SQL LIKE 需转义 %/_/\, 避免通配符放大匹配范围。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { escapeLikePattern } from '@openliri/knowledge/search/routerText';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';
import { RuleStore } from '@openliri/knowledge/rule/RuleStore';
import { RecordStore } from '@openliri/knowledge/record/RecordStore';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

const dir = mkdtempSync(join(tmpdir(), 'kb-like-escape-'));

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('escapeLikePattern', () => {
  it('转义反斜杠、百分号与下划线', () => {
    expect(escapeLikePattern('50%_a\\b')).toBe('50\\%\\_a\\\\b');
  });
});

describe('检索存储 LIKE 字面量匹配', () => {
  it('SourceChunkStore 查询 % 只命中包含字面 % 的块，_ 不匹配任意字符', async () => {
    const store = new SourceChunkStore(join(dir, 'source.db'));
    try {
      await store.replaceForRaw('raw.pdf', [
        { rawPath: 'raw.pdf', seq: 0, text: '折扣 50% 促销' },
        { rawPath: 'raw.pdf', seq: 1, text: '标识 a_b 测试' },
        { rawPath: 'raw.pdf', seq: 2, text: '标识 aXb 测试' },
      ]);
      const percent = await store.search('%');
      expect(percent.map((c) => c.seq)).toEqual([0]);
      const underscore = await store.search('a_b');
      expect(underscore.map((c) => c.seq)).toEqual([1]);
    } finally {
      await store.close();
    }
  });

  it('RuleStore 查询 % 不返回不含字面 % 的规则', async () => {
    const store = new RuleStore(join(dir, 'rule.db'));
    try {
      await store.upsert({
        id: 'r1',
        kind: 'guideline',
        statement: '折扣 50% 规则',
        constraintStrength: 'should',
        domain: 'knowledge',
        sourceFile: 'a.md',
      });
      await store.upsert({
        id: 'r2',
        kind: 'guideline',
        statement: '普通规则',
        constraintStrength: 'should',
        domain: 'knowledge',
        sourceFile: 'b.md',
      });
      const hits = await store.search('%');
      expect(hits.map((r) => r.id)).toEqual(['r1']);
    } finally {
      await store.close();
    }
  });

  it('RecordStore 查询 _ 不匹配任意字符', async () => {
    const store = new RecordStore(join(dir, 'record.db'));
    try {
      await store.upsert({
        type: 'contract',
        key: 'A_B',
        data: { note: 'literal underscore' },
        evidence: {},
        domain: 'knowledge',
        sourceFile: 'a.md',
      });
      await store.upsert({
        type: 'contract',
        key: 'AXB',
        data: { note: 'wildcard should not match' },
        evidence: {},
        domain: 'knowledge',
        sourceFile: 'b.md',
      });
      const hits = await store.search('A_B');
      expect(hits.map((r) => r.key)).toEqual(['A_B']);
    } finally {
      await store.close();
    }
  });

  it('FAQService 查询 % 不返回不含字面 % 的条目', async () => {
    const store = new FAQService(join(dir, 'faq.db'));
    try {
      await store.create({
        knowledgeBaseName: 'default',
        question: '如何享受 50% 折扣？',
        answer: '满足条件即可',
      });
      await store.create({
        knowledgeBaseName: 'default',
        question: '如何修改密码？',
        answer: '进入设置页面',
      });
      const hits = await store.search({ query: '%', topK: 10 });
      expect(hits.map((f) => f.question)).toEqual(['如何享受 50% 折扣？']);
    } finally {
      await store.close();
    }
  });
});
