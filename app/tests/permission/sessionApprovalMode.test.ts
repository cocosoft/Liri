// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13：会话级审批模式的**单一判定**（下沉后回归）。
 *
 * 口径（P2-B 2026-11-17 用户裁定，行为不变）：
 *  - 显式 `metadata.approvalMode` 永远优先（含显式 `ask`）；
 *  - 本地桌面会话（`type==='local'` 或 `metadata.sessionType==='local'`）缺省 `auto-local`；
 *  - 渠道 / 无人值守会话保持 `ask`；
 *  - 总闸 `FEATURE_SESSION_AUTO_LOCAL=false` ⇒ 全部回到 `ask`。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { resolveSessionApprovalMode } from '@openliri/infra/permission';

const FLAG = 'FEATURE_SESSION_AUTO_LOCAL';
let prev: string | undefined;

beforeEach(() => {
  prev = process.env[FLAG];
  delete process.env[FLAG];
});
afterEach(() => {
  if (prev === undefined) delete process.env[FLAG];
  else process.env[FLAG] = prev;
});

describe('resolveSessionApprovalMode：单一判定', () => {
  it('本地会话（实体 type=local）⇒ auto-local', () => {
    expect(resolveSessionApprovalMode({ sessionType: 'local' })).toBe(
      'auto-local'
    );
  });

  it('本地会话（仅 metadata.sessionType=local）⇒ auto-local', () => {
    expect(resolveSessionApprovalMode({ metaSessionType: 'local' })).toBe(
      'auto-local'
    );
  });

  it('渠道会话 ⇒ ask（不因本机默认放宽）', () => {
    expect(resolveSessionApprovalMode({ metaSessionType: 'channel' })).toBe(
      'ask'
    );
    expect(resolveSessionApprovalMode({})).toBe('ask');
  });

  it('显式声明优先（含显式 ask，以及渠道会话显式 auto-local）', () => {
    expect(
      resolveSessionApprovalMode({
        declared: 'ask',
        sessionType: 'local',
      })
    ).toBe('ask');
    expect(
      resolveSessionApprovalMode({
        declared: 'auto-local',
        metaSessionType: 'channel',
      })
    ).toBe('auto-local');
  });

  it('脏值不参与判定（回落本机默认）', () => {
    expect(
      resolveSessionApprovalMode({
        declared: 'alwaysAsk',
        sessionType: 'local',
      })
    ).toBe('auto-local');
  });

  it('总闸关闭 ⇒ 本地会话也回到 ask', () => {
    process.env[FLAG] = 'false';
    expect(resolveSessionApprovalMode({ sessionType: 'local' })).toBe('ask');
  });
});
