/**
 * Issue #1310：知识库名称校验类型守卫与 Windows 保留设备名防护。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSafeKnowledgeBaseName,
  assertValidKnowledgeBaseName,
  isReservedKnowledgeDir,
} from '@openliri/knowledge/knowledgeBaseNames';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-base-name-guard-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('知识库名称校验守卫', () => {
  it('非字符串统一领域报错；拒绝 Windows 设备名；正常名称不回归', () => {
    expect(() => assertValidKnowledgeBaseName(123 as never)).toThrow(
      /非法知识库名称/
    );
    expect(() => assertValidKnowledgeBaseName(null as never)).toThrow(
      /非法知识库名称/
    );
    expect(() => assertValidKnowledgeBaseName(undefined as never)).toThrow(
      /非法知识库名称/
    );
    for (const name of ['CON', 'con.txt', 'LPT1', 'nul']) {
      expect(() => assertValidKnowledgeBaseName(name)).toThrow(
        /非法知识库名称/
      );
    }
    expect(() => assertSafeKnowledgeBaseName(root, 'CON')).toThrow(
      /非法知识库名称/
    );

    expect(assertValidKnowledgeBaseName(' notes ')).toBe('notes');
    expect(assertValidKnowledgeBaseName('my-base')).toBe('my-base');
    expect(isReservedKnowledgeDir(123 as never)).toBe(false);
  });
});
