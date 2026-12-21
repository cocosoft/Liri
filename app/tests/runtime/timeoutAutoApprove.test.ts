/**
 * 审批超时策略（2026-12-21）回归：
 * - 默认关闭（超时一律拒绝）；
 * - 仅显式开启 + 可逆本地工作区内写（risk=write + workspaceMarker=inside）才可自动放行；
 * - shell / external / 工作区外 / 缺标记 / 命令类 / 删除改名类 / PDCA / 阶段审批 / 破坏性标记一律不放行。
 */
import { describe, expect, it } from 'bun:test';
import {
  isTimeoutAutoApprovable,
  parseTimeoutAutoApproveEnabled,
} from '@openliri/service/runtime/inbox/timeoutAutoApprove';

const base = {
  id: 'ib-1',
  type: 'approval',
  source: 'permission',
  status: 'pending',
  metadata: {
    toolName: 'file_write',
    risk: 'write',
    workspaceMarker: 'inside',
  },
};

describe('timeoutAutoApprove：配置解析', () => {
  it('只认严格 true / "true"，其余关闭', () => {
    expect(parseTimeoutAutoApproveEnabled(true)).toBe(true);
    expect(parseTimeoutAutoApproveEnabled('true')).toBe(true);
    expect(parseTimeoutAutoApproveEnabled(' TRUE ')).toBe(true);
    expect(parseTimeoutAutoApproveEnabled(false)).toBe(false);
    expect(parseTimeoutAutoApproveEnabled('1')).toBe(false);
    expect(parseTimeoutAutoApproveEnabled(undefined)).toBe(false);
  });
});

describe('timeoutAutoApprove：资格判定', () => {
  it('默认关闭 ⇒ 任何卡都不自动放行', () => {
    expect(isTimeoutAutoApprovable(base, { enabled: false })).toBe(false);
  });

  it('开启 + 工作区内本地写 ⇒ 资格通过', () => {
    expect(isTimeoutAutoApprovable(base, { enabled: true })).toBe(true);
  });

  it('shell / external / undeclared / read 均不放行', () => {
    for (const risk of ['shell', 'external', 'undeclared', 'read']) {
      expect(
        isTimeoutAutoApprovable(
          { ...base, metadata: { ...base.metadata, risk } },
          { enabled: true }
        )
      ).toBe(false);
    }
  });

  it('工作区外 / 未声明工作区 / 缺标记均不放行', () => {
    for (const marker of ['outside', 'no-workspace', undefined]) {
      const metadata: Record<string, unknown> = { ...base.metadata };
      if (marker === undefined) delete metadata.workspaceMarker;
      else metadata.workspaceMarker = marker;
      expect(
        isTimeoutAutoApprovable({ ...base, metadata }, { enabled: true })
      ).toBe(false);
    }
  });

  it('带命令文本 / 破坏性标记 / 删除改名类工具名均不放行', () => {
    expect(
      isTimeoutAutoApprovable(
        { ...base, metadata: { ...base.metadata, command: 'echo hi' } },
        { enabled: true }
      )
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable(
        { ...base, metadata: { ...base.metadata, destructive: true } },
        { enabled: true }
      )
    ).toBe(false);
    for (const toolName of [
      'file_delete',
      'file_remove',
      'file_move',
      'file_rename',
    ]) {
      expect(
        isTimeoutAutoApprovable(
          { ...base, metadata: { ...base.metadata, toolName } },
          { enabled: true }
        )
      ).toBe(false);
    }
  });

  it('PDCA / 阶段审批 / 工作区申请 / 非审批卡 / 非 permission 来源均不放行', () => {
    expect(
      isTimeoutAutoApprovable(
        { ...base, metadata: { ...base.metadata, pdcaTaskId: 'pdca_1' } },
        { enabled: true }
      )
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable(
        { ...base, metadata: { ...base.metadata, approvalKind: 'stage' } },
        { enabled: true }
      )
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable(
        { ...base, metadata: { ...base.metadata, kind: 'workspace-scope' } },
        { enabled: true }
      )
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable({ ...base, type: 'question' }, { enabled: true })
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable({ ...base, source: 'pdca' }, { enabled: true })
    ).toBe(false);
    expect(
      isTimeoutAutoApprovable({ ...base, status: 'replied' }, { enabled: true })
    ).toBe(false);
  });

  it('缺工具名不放行（无法证明可逆）', () => {
    const metadata: Record<string, unknown> = { ...base.metadata };
    delete metadata.toolName;
    expect(
      isTimeoutAutoApprovable({ ...base, metadata }, { enabled: true })
    ).toBe(false);
  });
});
