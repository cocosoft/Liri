/**
 * 会话准入闸门（2026-12-21）回归：
 * - 用户输入 / 审批后续跑始终准入；
 * - 后台来源（系统续跑/自唤醒/计划续跑）在会话仍有 pending 审批卡时拒绝准入；
 * - metadata 来源归类走结构化字段（不靠文案匹配）。
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'session-admission-'));
process.env.LIRI_DATA_DIR = dataDir;

const {
  admissionSourceFromMetadata,
  inspectSessionAdmission,
  isBackgroundAdmissionSource,
} = await import('../../src/chat/services/sessionAdmission');
const { inboxManager } = await import('@openliri/service/runtime/InboxManager');

beforeEach(async () => {
  await inboxManager.expireAllScopes(-1);
});

afterAll(() => {
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Windows：SQLite 句柄可能延迟释放
  }
});

describe('sessionAdmission：来源归类', () => {
  it('系统续跑 / 自唤醒 / 计划续跑 归为后台来源，用户输入始终准入', () => {
    expect(isBackgroundAdmissionSource('user_input')).toBe(false);
    expect(isBackgroundAdmissionSource('approval_resume')).toBe(false);
    expect(isBackgroundAdmissionSource('system_resume')).toBe(true);
    expect(isBackgroundAdmissionSource('self_wake')).toBe(true);
    expect(isBackgroundAdmissionSource('plan_resume')).toBe(true);
    expect(isBackgroundAdmissionSource('background')).toBe(true);
  });

  it('metadata 结构化字段归类', () => {
    expect(admissionSourceFromMetadata(undefined)).toBe('user_input');
    expect(admissionSourceFromMetadata({ systemResume: true })).toBe(
      'system_resume'
    );
    expect(admissionSourceFromMetadata({ selfWakeKind: 'timer' })).toBe(
      'self_wake'
    );
    expect(admissionSourceFromMetadata({ planResume: true })).toBe(
      'plan_resume'
    );
    expect(admissionSourceFromMetadata({ approvalResume: true })).toBe(
      'approval_resume'
    );
  });
});

describe('sessionAdmission：审批等待是会话级闸门', () => {
  it('有 pending 审批卡 ⇒ 后台来源拒绝准入；用户输入仍准入', async () => {
    const sessionId = 'sess-admission-pending';
    const submitted = await inboxManager.submit({
      sessionId,
      type: 'approval',
      title: '工具审批: file_write',
      message: '写入工作区文件',
      offlineCapable: true,
      source: 'permission',
      metadata: { toolName: 'file_write', risk: 'write' },
    });

    const user = await inspectSessionAdmission(sessionId, 'user_input');
    expect(user.admissible).toBe(true);

    const bg = await inspectSessionAdmission(sessionId, 'system_resume');
    expect(bg.admissible).toBe(false);
    expect(bg.reason).toBe('awaiting_approval');
    expect(bg.pendingApprovals).toBe(1);

    await inboxManager.expireByIds([submitted.id]);
    const after = await inspectSessionAdmission(sessionId, 'system_resume');
    expect(after.admissible).toBe(true);
  });

  it('无 pending 卡 ⇒ 后台来源准入', async () => {
    const result = await inspectSessionAdmission(
      'sess-admission-clear',
      'self_wake'
    );
    expect(result.admissible).toBe(true);
    expect(result.pendingApprovals).toBe(0);
  });
});
