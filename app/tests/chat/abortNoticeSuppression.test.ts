// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Q5（2026-11-30，真机 `session_mx1oo7p87e3cdfc741`）：中止与新消息竞态。
 *
 * 现象（events seq 120-123）：用户「请继续」与 abort 同刻到达（相隔 83ms）⇒ 旧轮把
 * 「⏹ 已按你的请求停止本轮生成」写回**旧** assistant 消息；前端按到达顺序渲染后，
 * 停止提示出现在新消息之后。
 *
 * 锁定：以本轮 assistant 消息的位置为界，其后已有 `user` 消息 ⇒ 抑制旧轮停止提示；
 * 其余情形（正常点停止 / 非用户中止 / 定位不到消息）一律保持既有行为。
 */
import { describe, expect, it } from 'bun:test';
import {
  USER_ABORTED_SUFFIX,
  resolveTerminationOutput,
  shouldSuppressUserAbortNotice,
} from '../../src/chat/terminationOutput';

interface StubMessage {
  id: string;
  role: string;
}

const u = (id: string): StubMessage => ({ id, role: 'user' });
const a = (id: string): StubMessage => ({ id, role: 'assistant' });
const t = (id: string): StubMessage => ({ id, role: 'tool' });

describe('shouldSuppressUserAbortNotice（Q5：中止与新消息竞态）', () => {
  it('旧 assistant 之后已有新的 user 消息 ⇒ 抑制（真机 seq120-122）', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [u('u1'), a('a1'), t('t1'), u('u2')],
        assistantMessageId: 'a1',
      })
    ).toBe(true);
  });

  it('本轮用户消息在 assistant 之前（正常点停止）⇒ 不抑制', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [u('u1'), a('a1'), t('t1')],
        assistantMessageId: 'a1',
      })
    ).toBe(false);
  });

  it('assistant 之后只有工具/助手消息 ⇒ 不抑制', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [u('u1'), a('a1'), t('t1'), a('a2')],
        assistantMessageId: 'a1',
      })
    ).toBe(false);
  });

  it('非用户中止（如 system_aborted）⇒ 不抑制', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'system_aborted',
        messages: [u('u1'), a('a1'), u('u2')],
        assistantMessageId: 'a1',
      })
    ).toBe(false);
  });

  it('定位不到本次 assistant 消息 ⇒ 保守不抑制（保持既有行为）', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [u('u1'), u('u2')],
        assistantMessageId: 'missing',
      })
    ).toBe(false);
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [u('u1'), u('u2')],
      })
    ).toBe(false);
  });

  it('无消息 / 空数组 ⇒ 不抑制', () => {
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: [],
        assistantMessageId: 'a1',
      })
    ).toBe(false);
    expect(
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        assistantMessageId: 'a1',
      })
    ).toBe(false);
  });
});

describe('resolveTerminationOutput：中止收尾（Q5）', () => {
  const base = {
    reason: 'aborted' as const,
    iteration: 1,
    maxIterations: 20,
    isLongTaskSignal: false,
    droppedToolCallsAtStop: 0,
    maxTotalDurationMs: 600_000,
  };

  it('新消息已到 ⇒ 不写停止提示，也不落空输出兜底', () => {
    const out = resolveTerminationOutput({
      ...base,
      messages: [u('u1'), a('a1'), u('u2')],
      assistantMessageId: 'a1',
    });
    expect(out.suffix).toBe('');
    // 旧轮保持无提示；不得变成「⚠️ 本次未能生成回复」
    expect(out.emptyOutputFallback).toBe(false);
  });

  it('正常点停止 ⇒ 保留同源停止提示', () => {
    const out = resolveTerminationOutput({
      ...base,
      messages: [u('u1'), a('a1')],
      assistantMessageId: 'a1',
    });
    expect(out.suffix).toBe(USER_ABORTED_SUFFIX);
  });
});
