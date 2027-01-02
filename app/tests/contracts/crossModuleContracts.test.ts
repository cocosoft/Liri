import { describe, expect, test } from 'bun:test';
import {
  ContractViolationError,
  assertFileReadToolInputAlignment,
  assertReadReuseNotPaginated,
  assertSideChatUsageEventCoverage,
  isPaginatedReadInput,
  runCrossModuleContracts,
} from '@openliri/infra/contracts';

describe('跨模块契约断言（#2912）', () => {
  test('分页读取参数必须禁止复用', () => {
    expect(isPaginatedReadInput({ file_path: '/a', pageRange: '2' })).toBe(
      true
    );
    expect(isPaginatedReadInput({ file_path: '/a', page: 3 })).toBe(true);
    expect(isPaginatedReadInput({ file_path: '/a', offset: 0 })).toBe(true);
    expect(isPaginatedReadInput({ file_path: '/a' })).toBe(false);
    expect(() =>
      assertReadReuseNotPaginated({ file_path: '/a', pageRange: '2' })
    ).toThrow(ContractViolationError);
  });

  test('FILE_READ_TOOL_NAMES 仅包含 file_path 整文件读取工具', () => {
    expect(() => assertFileReadToolInputAlignment()).not.toThrow();
  });

  test('sidechat usage 查询类型覆盖关键事件', () => {
    expect(() =>
      assertSideChatUsageEventCoverage([
        'turn/start',
        'user/message',
        'assistant/text',
      ])
    ).not.toThrow();
    expect(() => assertSideChatUsageEventCoverage(['turn/start'])).toThrow(
      ContractViolationError
    );
  });

  test('汇总契约执行通过', () => {
    expect(() => runCrossModuleContracts()).not.toThrow();
  });
});
