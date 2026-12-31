/** 工具失败率/分类集中指标回归（issue #2713） */
import { beforeEach, describe, expect, it } from 'bun:test';
import {
  getToolInvocationDiagnosticsSnapshot,
  recordToolInvocation,
  resetToolMetricsForTest,
} from '../../src/tools/monitoring/ToolMetrics';
import { handleToolMetrics } from '../../src/infrastructure/http/handlers/monitoring-handlers';
import { setCoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import { createToolMetricsOpsFacade } from '../../src/entrypoints/coreApiAppDepsFacades';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';

setCoreApiAppDeps(
  minimalCoreApiAppDeps({ toolMetricsOps: createToolMetricsOpsFacade() })
);

beforeEach(() => {
  resetToolMetricsForTest();
});

describe('工具失败率/分类集中指标 (#2713)', () => {
  it('按 tool/failureKind/code 聚合，aborted 与 pending_approval 不计入 toolErrors', () => {
    recordToolInvocation({
      toolName: 'bash',
      durationMs: 10,
      success: true,
      status: 'success',
      failureKind: 'success',
      code: 'ok',
    });
    recordToolInvocation({
      toolName: 'bash',
      durationMs: 20,
      success: false,
      status: 'error',
      failureKind: 'tool_error',
      code: 'wrong_shell',
    });
    recordToolInvocation({
      toolName: 'powershell',
      durationMs: 30,
      success: false,
      status: 'aborted',
      failureKind: 'aborted',
      code: 'aborted',
    });
    recordToolInvocation({
      toolName: 'file_write',
      durationMs: 5,
      success: false,
      status: 'pending_approval',
      failureKind: 'permission_denied',
      code: 'approval_required',
    });

    const snapshot = getToolInvocationDiagnosticsSnapshot();
    expect(snapshot.total).toBe(4);
    expect(snapshot.success).toBe(1);
    expect(snapshot.toolErrors).toBe(1);
    expect(snapshot.aborted).toBe(1);
    expect(snapshot.pendingApproval).toBe(1);
    expect(snapshot.byTool.bash?.total).toBe(2);
    expect(snapshot.byTool.bash?.errors).toBe(1);
    expect(snapshot.byTool.powershell?.aborted).toBe(1);
    expect(snapshot.byFailureKind.tool_error).toBe(1);
    expect(snapshot.byCode.wrong_shell).toBe(1);
    expect(snapshot.byCode.aborted).toBe(1);
  });

  it('HTTP handler 返回可查询快照', async () => {
    recordToolInvocation({
      toolName: 'bash',
      durationMs: 12,
      success: false,
      status: 'error',
      failureKind: 'safety_blocked',
      code: 'redirect_denied',
    });
    let body = '';
    const res = {
      writeHead: () => {},
      end: (chunk: string) => {
        body = chunk;
      },
    } as unknown as import('http').ServerResponse;
    await handleToolMetrics(
      {} as never,
      {} as import('http').IncomingMessage,
      res
    );
    const parsed = JSON.parse(body);
    expect(parsed.total).toBe(1);
    expect(parsed.toolErrors).toBe(1);
    expect(parsed.byCode.redirect_denied).toBe(1);
  });
});
