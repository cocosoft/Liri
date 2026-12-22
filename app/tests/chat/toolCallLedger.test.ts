// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具调用账本（P2-1，2026-12-21）
 *
 * 契约：
 * - 参数规范化：对象键顺序无关、数组保序、易变键按显式白名单剔除；
 * - 同参只读调用第 2 次 reuse、第 3 次起 inject_correction、第 5 次 converge；
 * - 非只读工具不触发 reuse，但同样在重复时纠偏/收敛；
 * - snapshot 可反映重复组与重复调用数。
 */

import { describe, expect, test } from 'bun:test';
import {
  ToolCallLedger,
  canonicalizeToolArgs,
} from '../../src/chat/toolCallLedger';

describe('canonicalizeToolArgs', () => {
  test('对象键顺序不同但语义相同 ⇒ 同一 key', () => {
    expect(canonicalizeToolArgs({ b: 1, a: { y: 2, x: 1 } })).toBe(
      canonicalizeToolArgs({ a: { x: 1, y: 2 }, b: 1 })
    );
  });

  test('数组顺序保留；显式 volatile 键被剔除', () => {
    expect(canonicalizeToolArgs({ list: [1, 2] })).not.toBe(
      canonicalizeToolArgs({ list: [2, 1] })
    );
    const a = canonicalizeToolArgs(
      { path: 'x', timestamp: 111, nested: { requestId: 'r1', v: 1 } },
      ['timestamp', 'requestId']
    );
    const b = canonicalizeToolArgs(
      { path: 'x', timestamp: 222, nested: { requestId: 'r2', v: 1 } },
      ['timestamp', 'requestId']
    );
    expect(a).toBe(b);
  });

  test('循环引用不抛错且稳定', () => {
    const value: Record<string, unknown> = { a: 1 };
    value.self = value;
    expect(() => canonicalizeToolArgs(value)).not.toThrow();
  });
});

describe('ToolCallLedger.record', () => {
  test('只读工具重复决策：allow → reuse → inject_correction → ... → converge', () => {
    const ledger = new ToolCallLedger();
    const call = { name: 'grep', input: { pattern: 'x' } };
    const decisions = Array.from(
      { length: 5 },
      () => ledger.record(call).decision
    );
    expect(decisions).toEqual([
      'allow',
      'reuse',
      'inject_correction',
      'inject_correction',
      'converge',
    ]);
  });

  test('非只读工具第 2 次不 reuse，第 3 次纠偏、第 5 次收敛', () => {
    const ledger = new ToolCallLedger();
    const call = { name: 'file_write', input: { path: 'x', content: 'a' } };
    const decisions = Array.from(
      { length: 5 },
      () => ledger.record(call).decision
    );
    expect(decisions).toEqual([
      'allow',
      'allow',
      'inject_correction',
      'inject_correction',
      'converge',
    ]);
  });

  test('不同参数/不同工具互不累计；snapshot 统计重复组与重复调用', () => {
    const ledger = new ToolCallLedger();
    ledger.record({ name: 'grep', input: { pattern: 'a' } });
    ledger.record({ name: 'grep', input: { pattern: 'a' } });
    ledger.record({ name: 'grep', input: { pattern: 'b' } });
    ledger.record({ name: 'glob', input: { pattern: '*.ts' } });
    const snapshot = ledger.snapshot();
    expect(snapshot.totalCalls).toBe(4);
    expect(snapshot.uniqueKeys).toBe(3);
    expect(snapshot.duplicateGroups).toBe(1);
    expect(snapshot.repeatedCalls).toBe(1);
  });
});
