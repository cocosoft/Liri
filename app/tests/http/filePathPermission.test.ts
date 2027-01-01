/**
 * HTTP 文件入口权限收敛回归（PERM-2b，2027-01-02）
 *
 * 目标：`checkFilePathPermission` 保留既有白名单/沙箱约束，同时把最终授权
 * 委托给统一权限内核（`authorizeToolCall`），不再自成一套 allow/deny 判定；
 * 拒绝原因结构化返回，供 HTTP 403 如实归因。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import path from 'node:path';

import * as permissionModule from '@openliri/infra/permission';
import type { AuthorizeOutcome } from '@openliri/infra/permission';
import * as kernelSpi from '@openliri/kernel/spi';
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { resolveOutputDir } from '@openliri/infra/environment';
import { checkFilePathPermission } from '../../src/infrastructure/http/handlers/handler-utils';

const VALID_PATH = path.join(resolveOutputDir(), 'file-permission-probe.txt');
const OUTSIDE_PATH = path.join(
  path.parse(resolveOutputDir()).root,
  'liri-not-allowed-probe.txt'
);

let outcome: AuthorizeOutcome = { allowed: true };
const seenRequests: Array<{
  toolName: string;
  args: Record<string, unknown>;
  context?: Record<string, unknown>;
}> = [];

const authSpy = spyOn(permissionModule, 'authorizeToolCall').mockImplementation(
  async (
    _port: unknown,
    request: {
      toolName: string;
      args: Record<string, unknown>;
      context?: Record<string, unknown>;
    }
  ): Promise<AuthorizeOutcome> => {
    seenRequests.push({
      toolName: request.toolName,
      args: request.args,
      context: request.context,
    });
    return outcome;
  }
);

afterAll(() => {
  authSpy.mockRestore();
});

beforeEach(() => {
  outcome = { allowed: true };
  seenRequests.length = 0;
});

describe('HTTP 文件入口统一授权（PERM-2b）', () => {
  test('白名单外路径 ⇒ 直接拒绝且不进入统一内核', async () => {
    const result = await checkFilePathPermission(
      OUTSIDE_PATH,
      SandboxPermission.READ_FILE
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('whitelist');
    expect(seenRequests).toHaveLength(0);
  });

  test('沙箱明确缺权 ⇒ 拒绝且不进入统一内核', async () => {
    const sandboxSpy = spyOn(kernelSpi, 'resolveSandbox').mockReturnValue({
      isWorkspacePermissionDenied: () => true,
    } as never);
    try {
      const result = await checkFilePathPermission(
        VALID_PATH,
        SandboxPermission.READ_FILE
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('sandbox');
      expect(seenRequests).toHaveLength(0);
    } finally {
      sandboxSpy.mockRestore();
    }
  });

  test('READ_FILE ⇒ 以 file_read 走统一内核并传文件路径/非交互上下文', async () => {
    const result = await checkFilePathPermission(
      VALID_PATH,
      SandboxPermission.READ_FILE
    );

    expect(result.allowed).toBe(true);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.toolName).toBe('file_read');
    expect(seenRequests[0]?.args).toEqual({ file_path: VALID_PATH });
    expect(seenRequests[0]?.context?.suppressInboxApproval).toBe(true);
    expect(seenRequests[0]?.context?.userId).toBe('local');
  });

  test('统一内核 deny ⇒ 拒绝并透传原因', async () => {
    outcome = { allowed: false, kind: 'deny', reason: 'rule-file-deny' };

    const result = await checkFilePathPermission(
      VALID_PATH,
      SandboxPermission.READ_FILE
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('rule-file-deny');
    expect(result.reason).not.toContain('whitelist');
    expect(seenRequests).toHaveLength(1);
  });

  test('统一内核 ask ⇒ 非交互 HTTP 入口 fail-closed 且如实标注需审批', async () => {
    outcome = {
      allowed: false,
      kind: 'ask',
      reason: 'needs approval',
      submittedToInbox: false,
    };

    const result = await checkFilePathPermission(
      VALID_PATH,
      SandboxPermission.READ_FILE
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('approval');
    expect(result.reason).not.toContain('whitelist');
    expect(seenRequests).toHaveLength(1);
  });

  test('WRITE_FILE ⇒ 映射到 file_write；非文件权限 fail-closed', async () => {
    expect(
      (await checkFilePathPermission(VALID_PATH, SandboxPermission.WRITE_FILE))
        .allowed
    ).toBe(true);
    expect(seenRequests[0]?.toolName).toBe('file_write');

    const unsupported = await checkFilePathPermission(
      VALID_PATH,
      SandboxPermission.EXECUTE
    );
    expect(unsupported.allowed).toBe(false);
    expect(unsupported.reason).toContain('unsupported');
    expect(seenRequests).toHaveLength(1);
  });
});
